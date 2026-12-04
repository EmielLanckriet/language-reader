import { describe, expect, it } from 'vitest';
import { Repository } from '../../src/lib/storage/repository';
import { queryRows } from '../../src/lib/storage/db';
import { freshDatabase } from './support';
import { buildHistory } from '../backup/support';

// Clean up cards (#59): the active words it reads, and the statuses it writes in one go.

async function library() {
	const db = await freshDatabase();
	const repository = new Repository(db);
	const [id] = await buildHistory(repository, ['我看书你来了'], []);
	const words = repository
		.getDocument(id)
		.tokens.filter((t) => t.isWord)
		.map((t) => t.lexemeId!);
	return { db, repository, words };
}

describe('Clean up cards', () => {
	it('reads only active words, each with its reading stability and frequency rank', async () => {
		const { repository, words } = await library();
		repository.setFrequency(['我', '书']);
		// A first Cards review makes a word active (spec 019).
		for (const w of words.slice(0, 3)) repository.recordReview(w, 3, undefined);
		repository.setStatus(words[2], 'ignored');
		const found = repository.cleanupWords();
		const memory = repository.getMemory(words);
		expect(new Set(found.map((w) => w.lexemeId))).toEqual(new Set(words.slice(0, 2)));
		for (const w of found) {
			expect(w.stability).toBe(memory.memory.get(w.lexemeId)!.reading!.stability);
			expect(w.rank).toBe(w.form === '我' ? 0 : w.form === '书' ? 1 : undefined);
		}
	});

	it('writes several statuses as setStatus would, one by one', async () => {
		const one = await library();
		const many = await library();
		const changes = [
			{ lexemeId: one.words[0], status: 'retired' as const },
			{ lexemeId: one.words[1], status: 'ignored' as const }
		];
		for (const r of [one, many])
			for (const w of r.words.slice(0, 2))
				r.repository.recordReview(w, 3, undefined, '2026-12-01T10:00:00.000Z');
		for (const c of changes) one.repository.setStatus(c.lexemeId, c.status);
		many.repository.setStatuses(changes);
		const state = (db: typeof one.db) =>
			['word_status', 'memory'].map((t) => queryRows(db, `SELECT * FROM ${t} ORDER BY 1, 2`));
		expect(state(many.db)).toEqual(state(one.db));
		expect(many.repository.getStatuses(one.words.slice(0, 2))).toEqual(
			new Map([
				[one.words[0], 'retired'],
				[one.words[1], 'ignored']
			])
		);
	});

	it('writes none of them when one is refused', async () => {
		const { db, repository, words } = await library();
		const before = queryRows(db, 'SELECT * FROM status_change');
		expect(() =>
			repository.setStatuses([
				{ lexemeId: words[0], status: 'retired' },
				{ lexemeId: words[1], status: 'known' as never }
			])
		).toThrow();
		expect(queryRows(db, 'SELECT * FROM status_change')).toEqual(before);
	});
});
