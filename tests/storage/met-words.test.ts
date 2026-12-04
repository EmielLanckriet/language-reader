import { expect, it } from 'vitest';
import { MET_WORD_PAIRS, Repository } from '../../src/lib/storage/repository';
import { queryRows, type Database } from '../../src/lib/storage/db';
import { open, seal } from '../../src/lib/backup/format';
import { freshDatabase, pairwiseAnalyzer } from './support';
import { resolveTokens, stampOf } from '../../src/lib/analyzer/resolve';
import metWordSql from '../../src/lib/storage/migrations/007-met-word.sql?raw';
import { buildHistory } from '../backup/support';

// ADR-0051: `met_word` is kept as records arrive, and must always equal a rebuild from the log.

const kept = (db: Database) =>
	queryRows(db, 'SELECT document_id, lexeme_id FROM met_word ORDER BY document_id, lexeme_id');
const rebuilt = (db: Database) =>
	queryRows(
		db,
		`SELECT DISTINCT document_id, lexeme_id FROM (${MET_WORD_PAIRS}) ORDER BY document_id, lexeme_id`
	);

it('keeps the words met in each document as a rebuild from the log would give them', async () => {
	const db = await freshDatabase();
	const repository = new Repository(db);
	const [reading, video, other] = await buildHistory(
		repository,
		['我看书了', '你好吗他', '他们去'],
		[]
	);
	const at = '2026-12-04T10:00:00.000Z';
	const word = (document: number, index: number) =>
		repository.getDocument(document).tokens.filter((token) => token.isWord)[index];
	const check = (step: string) => expect(kept(db), step).toEqual(rebuilt(db));
	check('nothing met');

	const read = repository.startSession(reading, 'reading');
	repository.recordEncounters(read, [
		{ kind: 'read', at, documentId: reading, fromOffset: 0, toOffset: 3 }
	]);
	const played = repository.startSession(video, 'media');
	repository.recordEncounters(played, [
		{
			kind: 'played',
			at,
			documentId: video,
			fromOffset: 0,
			toOffset: 2,
			mediaMs: 0,
			speed: 1,
			textVisible: true,
			detail: { toMs: 2000 }
		}
	]);
	const lookup = word(other, 2);
	repository.recordEncounters(repository.startSession(other, 'reading'), [
		{
			kind: 'lookup',
			at,
			lexemeId: lookup.lexemeId,
			documentId: other,
			fromOffset: lookup.start,
			toOffset: lookup.end
		}
	]);
	check('read, played and looked up');
	expect(kept(db).length).toBeGreaterThan(4);

	// The video re-derived (as the background upgrade does): words in pairs now, under what was played.
	const text = repository.getDocument(video).rawContent;
	repository.replaceTokens(
		video,
		resolveTokens(text, await pairwiseAnalyzer.analyze(text), pairwiseAnalyzer),
		stampOf(pairwiseAnalyzer)
	);
	check('re-derived');

	// 看书 joined: the document's tokens change under what was read.
	repository.correct('zh', '看书', [{ surface: '看书', key: '看书' }], {
		documentId: reading,
		fromOffset: 1,
		toOffset: 3
	});
	check('re-segmented');

	repository.withdrawSession(played, 'test');
	check('withdrawn');
	repository.recordEncounters(played, [
		{ kind: 'read', at, documentId: video, fromOffset: 0, toOffset: 4 }
	]);
	check('a record in a withdrawn session');

	repository.removeDocument(other);
	check('a document removed');

	const targetDb = await freshDatabase();
	const target = new Repository(targetDb);
	target.restoreCopy(await open(JSON.stringify(await seal(repository.exportBody('test', at)))));
	expect(kept(targetDb)).toEqual(rebuilt(targetDb));

	repository.rebuildMetWords();
	check('rebuilt');

	// The migration fills it from a history that already exists, as the phone's will.
	db.exec('DROP TABLE met_word');
	db.exec(metWordSql);
	check('migrated');
});
