/**
 * Where domain types meet SQLite, and the only module besides db.ts permitted to know SQLite
 * exists (Constitution Principle V.4, enforced by tests/architecture/domain-purity.test.ts).
 *
 * See specs/001-reader-walking-skeleton/contracts/repository.md.
 */

import type { AnalyzerStamp, ResolvedToken } from '../analyzer/resolve';
import type { IngestedDocument } from '../content/types';
import type {
	DocumentId,
	HistoryEntry,
	LexemeId,
	Occurrence,
	Token,
	WordState
} from '../domain/types';
import { checkTiling } from '../domain/tiling';
import {
	applyCorrections,
	problemWith,
	rulesInForce,
	type Correction,
	type Part
} from '../domain/corrections';
import { codePointsOf } from '../domain/offsets';
import { helpOf, isHelped, lineRangesOf, type Help } from '../domain/helped';
import { baselineSet, checkParameterSet, type ParameterSet } from '../domain/fit';
import { default_w } from 'ts-fsrs';
import { assertion, inHistoryOrder } from '../domain/history';
import { evaluateDataset, TUNING_SCHEDULER, type TuningDataset } from '../domain/tuning';
import { RULE } from '../domain/memory';
import { legacyActive } from '../domain/legacy-active';
import {
	FEEDBACK_AFTER_MS,
	studyStreak,
	studyWeek,
	type StudyOverview,
	type StudySession,
	type StudyTotal,
	type VideoWay
} from '../domain/study';
import { projectStates, RETRACTED } from '../domain/state';
import {
	MAX_RANGE,
	validateEncounter,
	type Encounter,
	type SessionKind
} from '../domain/encounter';
import type { StepRecord } from '../domain/hardcore';
import type { CleanupWord } from '../domain/cleanup';
import {
	activation,
	replayStatuses,
	validateStatusChange,
	type Cause,
	type Position,
	type ReadingPoint,
	type Status,
	type StatusChange
} from '../domain/status';
import type { CardHelp } from '../domain/card-help';
import type { Noise } from '../domain/shares';
import { checkedExample, type AnkiExample } from '../domain/card-examples';
import type { FsrsParameters } from '../domain/anki';
import {
	memoryWithTrajectory,
	ruleKey,
	type Exposure,
	type HistoryEvent,
	type Mark,
	type Memory,
	type RuleStrengths,
	type WordHistory
} from '../domain/memory';
import type { AttentionAnswer, Engagement, Skill } from '../domain/encounter';
import { cardQueue, type Queue } from '../domain/queue';
import type { TaalInputs } from '../domain/taal';
import {
	type Database,
	type Row,
	deviceIdOf,
	lastInsertId,
	nextDeviceSeq,
	queryRows,
	run,
	transact
} from './db';

export interface RecentSession {
	title: string;
	modality: string;
	startedAt: string;
	encounters: {
		kind: string;
		word?: string;
		mediaMs?: number;
		speed?: number;
		textVisible?: boolean;
		detail: string;
		at: string;
	}[];
}

function memoryFromRow(row: Row): Memory {
	return {
		stability: Number(row.stability),
		difficulty: Number(row.difficulty),
		state: Number(row.state),
		lastAt: String(row.last_at),
		due: String(row.due),
		reps: Number(row.reps),
		lapses: Number(row.lapses),
		...(row.seeded === null ? {} : { seeded: String(row.seeded) })
	};
}

/** A row of the word list (issue #47): status, mark and each skill's memory, where there are any. */
export interface WordListEntry {
	id: LexemeId;
	form: string;
	/** Spec 019: retired when the word has no status change. */
	status: Status;
	mark?: string;
	reading?: Memory;
	listening?: Memory;
}

export interface WordDetail {
	met: { documentId: DocumentId; title: string }[];
	ankiExample: boolean;
	marks: { asserted: string; at: string; provenance: string }[];
}

/** A sentence a card shows its word in (research R9), in code points of its document. */
export interface CardSentence {
	source: 'reader' | 'anki';
	sourceTitle: string;
	sourceKey: string;
	available: boolean;
	documentId?: DocumentId;
	translation?: string;
	wordAudio?: string;
	sentenceAudio?: string;
	lineText?: string;
	lineFrom?: number;
	/** The sentence's range in the document. */
	from: number;
	to: number;
	text: string;
	/** The word's range within `text`. */
	wordFrom: number;
	wordTo: number;
	/** Its line in the document, which for a video is its subtitle line. */
	line: number;
}

export interface CardsToday {
	queue: Queue;
	words: Record<LexemeId, string>;
	counts: { due: number; fresh: number; awaitingContext: number };
}

/** History rows after this sequence number of this device: what an increment holds. */
type Since = { deviceId: string; seq: number };

/** The history tables, by the name a copy gives their rows. */
const HISTORY_TABLES: Record<keyof CopyCounts, string> = {
	events: 'status_event',
	sessions: 'session',
	encounters: 'encounter',
	corrections: 'correction_event',
	statuses: 'status_change'
};

/** A card's sentence ends at these, and at a line break. */
const SENTENCE_ENDS = new Set(['。', '！', '？', '!', '?']);

/** Enough to list a document without loading it. */
export interface DocumentSummary {
	id: DocumentId;
	title: string;
	createdAt: string;
	characterCount: number;
}

/**
 * A document and its tokens.
 *
 * Raw content *and* tokens, never tokens alone (contract obligation 1). Pagination,
 * re-segmentation and every future analyzer need the text, and a shape that returned only tokens
 * would have to be widened later — cheap in effort, but it is the kind of constraint that quietly
 * decides how slice 1 caches things.
 */
/**
 * How far an upgrade to a better analyzer has reached, when one is under way (ADR-0016).
 *
 * Absent on a document that is not mid-upgrade, which is every document until a batch lands and
 * every document again once the last one does.
 */
export interface PartialUpgrade {
	analyzer: string;
	version: string;
	/** Character offset. Tokens before it came from this analyzer; tokens from it on did not. */
	through: number;
}

/**
 * One instalment of an upgrade: the tokens for a stretch of the document, and where that stretch
 * begins and ends.
 *
 * `from` and `through` are character offsets on segmentation-unit boundaries, and `tokens` tile
 * exactly `[from, through)` with absolute offsets into the whole document.
 */
export interface UpgradeBatch {
	from: number;
	through: number;
	tokens: ResolvedToken[];
}

export interface StoredDocument {
	id: DocumentId;
	rawContent: string;
	contentType: string;
	language: string;
	analyzer: string;
	analyzerVersion: string;
	title: string;
	createdAt: string;
	tokens: Token[];
	/** Present only while an upgrade is part-way through this document (ADR-0016). */
	upgrade?: PartialUpgrade;
}

/** Raised when storage itself fails, as distinct from input being refused (FR-022). */
export { StorageFailure } from './failures';
import { StorageFailure } from './failures';
import {
	CopyRejected,
	FORMAT,
	copyDetail,
	restoredDetail,
	type CopyBody,
	type CopyCounts,
	type CopyCursor,
	type CopyIncrement
} from '../backup/format';
import { ankiImportOf, planImport, type AnkiExport } from '../domain/anki';

/** Every word a stretch covered in a session answered "I tapped every word I didn't know". */
/**
 * Sessions the reader withdrew (a test, a mistake): their encounters stay in the history, which is
 * append-only, but count for nothing in memory (ADR-0030).
 */
/** Checked when written, but a restored copy is not, so a missing field reads as not answered. */
function engagementOf(detail: string): Engagement {
	const { mode, attentive, followable } = JSON.parse(detail);
	return { mode: mode ?? null, attentive: attentive ?? null, followable: followable ?? null };
}

/** Change it when `applyCorrections` changes what it makes, so every document is checked again. */
const CORRECTIONS_PASS = 'corrections-2'; // 2: per document (ADR-0049)

/** What the words of one run (a dataset, a memory recompute) share; documents and sessions do not
 * change during one. */
interface HistoryRun {
	lines: Map<DocumentId, [number, number][]>;
	help: Map<number, Help>;
	/** How far before a token a read or played range can start, per document: see `reach`. */
	reach?: string;
	/** Each word's drill sightings, for every word at once: see `drillSightings`. */
	drilled?: Map<LexemeId, Row[]>;
	/** A run of a few words, as one grade or tap makes: drill sightings are found word by word. */
	few?: boolean;
}
const newRun = (few = false): HistoryRun => ({ lines: new Map(), help: new Map(), few });
/** Up to this many words, each word's drill sightings are cheaper found alone (issue #41). */
const FEW_WORDS = 8;

/** Enough to find where to pick up: each visit starts a session (Progress speed, 2026-12-04). */
const RECENT_SESSIONS = 50;
const WITHDRAWN = `SELECT session_id FROM encounter WHERE kind = 'withdrawn' AND session_id IS NOT NULL`;
const ENCOUNTERED_TOKEN = `EXISTS (SELECT 1 FROM encounter e
 WHERE e.document_id=t.document_id AND e.from_offset<=t.start AND e.to_offset>=t.end
 AND e.kind IN ('read','played','lookup','check')
 AND (e.session_id IS NULL OR e.session_id NOT IN (${WITHDRAWN})))`;

/**
 * Every word met in the library: a token inside an evidence encounter, or an Anki example. Starts
 * from the encounters and looks each one's tokens up by position: checking every token against the
 * encounters before it instead took 9 s on the phone at 67,617 tokens (issue #1), on every visit to
 * Cards, and held up every other storage call behind it.
 */
/** The kinds of encounter whose stretch counts as meeting its words (a card's sentence). */
const MET_KINDS = `'read', 'played', 'lookup', 'check'`;

/**
 * Each document's words met in a stretch outside withdrawn sessions: the rebuild of `met_word`
 * (ADR-0051). Distinct stretches first: most played ones are replays of the same lines.
 */
export const MET_WORD_PAIRS = `SELECT DISTINCT t.document_id, t.lexeme_id
  FROM (SELECT DISTINCT document_id, from_offset, to_offset FROM encounter
         WHERE kind IN (${MET_KINDS})
           AND (session_id IS NULL OR session_id NOT IN (${WITHDRAWN}))) e
  JOIN token t ON t.document_id = e.document_id
   AND t.start >= e.from_offset AND t.start <= e.to_offset AND t.end <= e.to_offset
 WHERE t.lexeme_id IS NOT NULL`;

/** The rule key's head before spec 019: memory rows under it say which words were active. */
const LEGACY_RULE = 'evidence-4+no-steps+known-2+stable-14';
/** The marks the switch deletes (spec 019, FR-017): status lives in its own table now. */
const OLD_MARKS = new Set(['ignored', 'learning', 'known', 'unknown', 'retired']);

/** Words tapped at least once, outside withdrawn sessions: the new-word budget's pool (spec 019). */
const TAPPED_WORDS = `SELECT lexeme_id FROM encounter
  WHERE kind IN ('lookup', 'check') AND lexeme_id IS NOT NULL
    AND (session_id IS NULL OR session_id NOT IN (${WITHDRAWN}))`;

/** Words met while reading, watching or tapping, or in an Anki example: a card has a sentence. */
export const ENCOUNTERED_WORDS = `SELECT lexeme_id FROM met_word
 UNION SELECT lexeme_id FROM encounter WHERE kind='anki-example' AND lexeme_id IS NOT NULL`;

const ATTENTIVELY_SEEN = `
  SELECT DISTINCT t.lexeme_id FROM encounter a
    JOIN encounter e ON e.session_id = a.session_id AND e.kind IN ('read', 'played')
    JOIN token t ON t.document_id = e.document_id
                AND t.start < e.to_offset AND t.end > e.from_offset
   WHERE a.kind = 'attention' AND json_extract(a.detail, '$.answer') = 'all'
     AND a.session_id NOT IN (${WITHDRAWN})
     AND t.lexeme_id IS NOT NULL`;

/**
 * As ATTENTIVELY_SEEN, but only where no English may have been shown over the word (evidence-3):
 * not in a session that ever unblurred or showed all English, nor under a reveal covering it or
 * recorded without its range. Cautious on purpose: it only decides what the sweep catches up, and a
 * word it leaves out still gets its memory when the session's answer is recorded.
 */
const ATTENTIVELY_CREDITABLE = `
  SELECT DISTINCT t.lexeme_id FROM encounter a
    JOIN encounter e ON e.session_id = a.session_id AND e.kind IN ('read', 'played')
    JOIN token t ON t.document_id = e.document_id
                AND t.start < e.to_offset AND t.end > e.from_offset
   WHERE a.kind = 'attention' AND json_extract(a.detail, '$.answer') = 'all'
     AND a.session_id NOT IN (${WITHDRAWN})
     AND t.lexeme_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM encounter s WHERE s.session_id = a.session_id AND (
           (s.kind = 'setting' AND (
              (json_extract(s.detail, '$.name') = 'blurEnglish' AND json_extract(s.detail, '$.value') = 0)
           OR (json_extract(s.detail, '$.name') = 'showAllEnglish' AND json_extract(s.detail, '$.value') = 1)))
        OR (s.kind = 'translation' AND (s.from_offset IS NULL
              OR (s.from_offset <= t.start AND s.to_offset >= t.end)))))`;

export class Repository {
	constructor(private readonly db: Database) {
		// Before anything reads a status (spec 019): a library from before it would show no Cards.
		this.switchToStatuses();
	}

	/**
	 * Store a document and the tokens derived from it.
	 *
	 * The tiling check is not defensive programming: an analyzer whose tokens do not tile the
	 * document would store text the reader could never see all of, and the failure would look like
	 * missing content rather than like a broken analyzer (FR-005).
	 */
	saveDocument(
		document: IngestedDocument,
		tokens: ResolvedToken[],
		analyzer: AnalyzerStamp
	): DocumentId {
		const problems = checkTiling(tokens, document.rawContent);
		if (problems.length > 0) {
			throw new StorageFailure(
				`${analyzer.name} v${analyzer.version} produced tokens that do not tile the document: ` +
					problems.join('; ')
			);
		}

		return transact(this.db, () => {
			run(
				this.db,
				`INSERT INTO document
           (raw_content, content_type, language, analyzer, analyzer_version, title, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
				[
					document.rawContent,
					document.contentType,
					document.language,
					analyzer.name,
					analyzer.version,
					document.title,
					new Date().toISOString()
				]
			);
			const documentId = lastInsertId(this.db);
			this.storeTokens(documentId, document.language, document.rawContent, tokens, 0, Infinity);
			return documentId;
		});
	}

	/**
	 * Replace a document's tokens with those of a different analyzer, and restamp it.
	 *
	 * This is the whole of re-derivation as far as storage is concerned, and it is deliberately one
	 * operation rather than three. Deleting tokens, inserting the new ones and updating the stamp
	 * must succeed or fail together: a document holding one analyzer's tokens under another
	 * analyzer's name is a lie no later reader could detect, and it is exactly what an interrupted
	 * three-step update would leave behind (FR-020).
	 *
	 * Reads nothing the reader earned and writes nothing they earned. `raw_content` is untouched;
	 * so are `status_event` and `word_state`. Lexemes are created for words that did not exist
	 * before and **none are deleted**, because marks point at them (FR-025).
	 *
	 * The tiling check runs before anything is written, for the same reason it does in
	 * `saveDocument`: tokens that do not tile would store text the reader could never see all of.
	 */
	replaceTokens(documentId: DocumentId, tokens: ResolvedToken[], analyzer: AnalyzerStamp): void {
		const rows = queryRows(this.db, 'SELECT raw_content, language FROM document WHERE id = ?', [
			documentId
		]);
		if (rows.length === 0) throw new StorageFailure(`No document with id ${documentId}.`);

		const rawContent = String(rows[0].raw_content);
		const language = String(rows[0].language);

		const problems = checkTiling(tokens, rawContent);
		if (problems.length > 0) {
			throw new StorageFailure(
				`${analyzer.name} v${analyzer.version} produced tokens that do not tile the document: ` +
					problems.join('; ')
			);
		}

		transact(this.db, () => {
			const remembered = this.memoryWordsIn(documentId, 0, Infinity);
			this.storeTokens(documentId, language, rawContent, tokens, 0, Infinity);

			// Every token in the document now came from this analyzer, so any partial upgrade that
			// was under way is not merely finished — it never happened, as far as what is stored is
			// concerned. Leaving the record behind would leave a boundary describing tokens that no
			// longer exist, which is precisely the disagreement FR-020 forbids.
			run(
				this.db,
				`UPDATE document
            SET analyzer = ?, analyzer_version = ?,
                upgrade_analyzer = NULL, upgrade_version = NULL, upgraded_through = 0
          WHERE id = ?`,
				[analyzer.name, analyzer.version, documentId]
			);
			// The words its stretches covered are its tokens, which just changed (research R4).
			for (const id of this.memoryWordsIn(documentId, 0, Infinity)) remembered.add(id);
			this.recomputeMemory(remembered);
		});
	}

	/**
	 * Advance a document's upgrade by one batch, and record how far it has now reached (ADR-0016).
	 *
	 * This is `replaceTokens` for a document too slow to re-derive in one go. The model costs about
	 * 4 s per 1,000 characters, so a whole-document write meant an interruption at 26 of 27 seconds
	 * discarded all 26 — and on a phone that is the ordinary outcome, not the unlucky one
	 * (research.md R20). Here each batch is durable the moment it lands.
	 *
	 * The invariant this method exists to keep, checked rather than assumed:
	 *
	 *   Tokens before `upgraded_through` came from the upgrade analyzer; tokens from it onward came
	 *   from the document's own stamp.
	 *
	 * Which is why a batch must begin exactly where the recorded upgrade left off. A gap would leave
	 * a stretch of tokens on the wrong side of the boundary, claimed for an analyzer that never saw
	 * them — undetectable afterwards, which is the failure ADR-0011 is about.
	 *
	 * **A batch by a different analyzer starts again from the beginning**, and must cover everything
	 * the superseded upgrade wrote. A prefix from a model that is no longer in force is not a head
	 * start; leaving any of it in place would leave tokens the boundary describes wrongly.
	 *
	 * When the boundary reaches the end of the document the upgrade becomes the stamp and the record
	 * clears, in this same transaction — so no state exists in which a finished document still says
	 * it is mid-upgrade.
	 *
	 * Earned data is untouched, exactly as in `replaceTokens`: `raw_content`, `status_event` and
	 * `word_state` are not read or written here, and lexemes are created but never deleted (FR-025).
	 */
	advanceUpgrade(documentId: DocumentId, batch: UpgradeBatch, upgrade: AnalyzerStamp): void {
		const rows = queryRows(
			this.db,
			`SELECT raw_content, language, analyzer, analyzer_version,
              upgrade_analyzer, upgrade_version, upgraded_through
         FROM document WHERE id = ?`,
			[documentId]
		);
		if (rows.length === 0) throw new StorageFailure(`No document with id ${documentId}.`);

		const row = rows[0];
		const rawContent = String(row.raw_content);
		const language = String(row.language);
		const documentLength = codePointsOf(rawContent).length;

		if (batch.through <= batch.from) {
			throw new StorageFailure(
				`An upgrade batch must move forward; this one covers [${batch.from}, ${batch.through}).`
			);
		}
		if (batch.from < 0 || batch.through > documentLength) {
			throw new StorageFailure(
				`Batch [${batch.from}, ${batch.through}) falls outside a document of ${documentLength} characters.`
			);
		}
		if (row.analyzer === upgrade.name && row.analyzer_version === upgrade.version) {
			throw new StorageFailure(
				`Document ${documentId} is already stamped ${upgrade.name} v${upgrade.version}; there is nothing to upgrade.`
			);
		}

		const recorded =
			row.upgrade_analyzer === null || row.upgrade_analyzer === undefined
				? undefined
				: {
						analyzer: String(row.upgrade_analyzer),
						version: String(row.upgrade_version),
						through: Number(row.upgraded_through)
					};
		const continuing =
			recorded !== undefined &&
			recorded.analyzer === upgrade.name &&
			recorded.version === upgrade.version;

		if (continuing) {
			if (batch.from !== recorded.through) {
				throw new StorageFailure(
					`The upgrade of document ${documentId} reached ${recorded.through}, but this batch starts at ${batch.from}.`
				);
			}
		} else {
			if (batch.from !== 0) {
				throw new StorageFailure(
					`An upgrade to ${upgrade.name} v${upgrade.version} must start at the beginning of document ${documentId}, not at ${batch.from}.`
				);
			}
			if (recorded !== undefined && batch.through < recorded.through) {
				throw new StorageFailure(
					`Document ${documentId} was upgraded to ${recorded.through} by ${recorded.analyzer} v${recorded.version}; a batch replacing that upgrade must cover at least as much, not ${batch.through}.`
				);
			}
		}

		transact(this.db, () => {
			// No stored token may cross either edge of the batch. It cannot happen while both
			// analyzers respect the same segmentation units (ADR-0013), and if it ever does, half a
			// token would be deleted and the document would stop tiling — so it is checked here,
			// where the cause is still visible, rather than discovered later as missing text.
			const straddling = queryRows(
				this.db,
				`SELECT start, end FROM token
          WHERE document_id = ?
            AND ((start < ? AND end > ?) OR (start < ? AND end > ?))`,
				[documentId, batch.from, batch.from, batch.through, batch.through]
			);
			if (straddling.length > 0) {
				const spans = straddling.map((token) => `[${token.start}, ${token.end})`).join(', ');
				throw new StorageFailure(
					`Batch [${batch.from}, ${batch.through}) of document ${documentId} would cut stored tokens ${spans} in half.`
				);
			}

			// A restored document arrives with no words at all (restoreCopy): nothing past the batch to
			// tile, so only the stretch up to it is checked. Otherwise the first batch of every restored
			// document too long for one batch failed for ever (issue #56).
			const nothingAhead =
				queryRows(this.db, 'SELECT 1 FROM token WHERE document_id = ? AND start >= ? LIMIT 1', [
					documentId,
					batch.from
				]).length === 0;
			const remembered = this.memoryWordsIn(documentId, batch.from, batch.through);
			this.storeTokens(documentId, language, rawContent, batch.tokens, batch.from, batch.through);

			// Read back rather than reasoned about. `saveDocument` and `replaceTokens` can check the
			// tokens they were handed, because those are all the tokens there will be; a batch is
			// only part of a document, so the only way to know the *document* still tiles is to ask
			// it. The transaction rolls back if it does not.
			const stored = queryRows(
				this.db,
				'SELECT start, end FROM token WHERE document_id = ? ORDER BY start',
				[documentId]
			).map((token) => ({ start: Number(token.start), end: Number(token.end) }));

			const problems = checkTiling(
				stored,
				nothingAhead ? codePointsOf(rawContent).slice(0, batch.through).join('') : rawContent
			);
			if (problems.length > 0) {
				throw new StorageFailure(
					`${upgrade.name} v${upgrade.version} advancing document ${documentId} to ${batch.through} ` +
						`left tokens that do not tile it: ${problems.join('; ')}`
				);
			}

			for (const id of this.memoryWordsIn(documentId, batch.from, batch.through))
				remembered.add(id);
			this.recomputeMemory(remembered);

			if (batch.through === documentLength) {
				run(
					this.db,
					`UPDATE document
              SET analyzer = ?, analyzer_version = ?,
                  upgrade_analyzer = NULL, upgrade_version = NULL, upgraded_through = 0
            WHERE id = ?`,
					[upgrade.name, upgrade.version, documentId]
				);
			} else {
				run(
					this.db,
					`UPDATE document
              SET upgrade_analyzer = ?, upgrade_version = ?, upgraded_through = ?
            WHERE id = ?`,
					[upgrade.name, upgrade.version, batch.through, documentId]
				);
			}
		});
	}

	/**
	 * The documents whose tokens did not come from the analyzer now in use.
	 *
	 * Staleness is derived by comparing stamps rather than stored as a flag. A flag would be a
	 * second source of truth about the same fact, and the two could disagree — after an interrupted
	 * write, or after a browser update changed the segmenter's fingerprint underneath us. There is
	 * nothing here to fall out of step, and an interruption simply leaves the document stale, which
	 * is a safe resting state (FR-021).
	 */
	staleDocumentIds(analyzerName: string, analyzerVersion: string): DocumentId[] {
		return queryRows(
			this.db,
			`SELECT id FROM document
        WHERE analyzer IS NOT ? OR analyzer_version IS NOT ?
        ORDER BY id`,
			[analyzerName, analyzerVersion]
		).map((row) => Number(row.id));
	}

	/**
	 * Delete a document, or hide it when any history points into it (spec 007, research R11).
	 *
	 * A mark, a session or an encounter made in a document is earned data, and its offsets mean
	 * something only while the text is there. Such a document is hidden from the library and kept,
	 * text and tokens alike; one nothing points at is deleted outright. Lexemes are never deleted
	 * here, because marks point at them whichever document they came from. Its media files are the
	 * caller's (media/store.ts).
	 */
	removeDocument(id: DocumentId): 'deleted' | 'hidden' {
		return transact(this.db, () => this.hideOrDelete(id));
	}

	private hideOrDelete(id: DocumentId): 'deleted' | 'hidden' {
		const pointing = queryRows(
			this.db,
			`SELECT (SELECT COUNT(*) FROM status_event WHERE document_id = ?)
              + (SELECT COUNT(*) FROM session WHERE document_id = ?)
              + (SELECT COUNT(*) FROM encounter WHERE document_id = ?)
              + (SELECT COUNT(*) FROM correction_event WHERE document_id = ?) AS n`,
			[id, id, id, id]
		)[0];
		if (Number(pointing.n) > 0) {
			run(this.db, 'UPDATE document SET removed_at = ? WHERE id = ? AND removed_at IS NULL', [
				new Date().toISOString(),
				id
			]);
			return 'hidden';
		}
		run(this.db, 'DELETE FROM token WHERE document_id = ?', [id]);
		run(this.db, 'DELETE FROM analyzed_token WHERE document_id = ?', [id]);
		run(this.db, 'DELETE FROM met_word WHERE document_id = ?', [id]);
		run(this.db, 'DELETE FROM document WHERE id = ?', [id]);
		return 'deleted';
	}

	/**
	 * A video's new subtitles (issue #9): the replacement takes the old document's place in the
	 * library, and the old one goes as a deleted one does, hidden while history points into it.
	 */
	replaceDocument(old: DocumentId, replacement: DocumentId): 'deleted' | 'hidden' {
		return transact(this.db, () => {
			run(
				this.db,
				'UPDATE document SET created_at = (SELECT created_at FROM document WHERE id = ?) WHERE id = ?',
				[old, replacement]
			);
			return this.hideOrDelete(old);
		});
	}

	/** How far into each of these videos playback has reached, in ms: the library's progress. */
	playedThrough(documentIds: DocumentId[]): Map<DocumentId, number> {
		if (documentIds.length === 0) return new Map();
		const rows = queryRows(
			this.db,
			`SELECT document_id, MAX(json_extract(detail, '$.toMs')) AS through FROM encounter
        WHERE kind = 'played' AND document_id IN (${documentIds.map(() => '?').join(', ')})
        GROUP BY document_id`,
			documentIds
		);
		return new Map(rows.map((row) => [Number(row.document_id), Number(row.through)]));
	}

	/** Where playback last stopped in each of these videos: the end of its latest played stretch. */
	lastPlayed(documentIds: DocumentId[]): Map<DocumentId, { at: string; toMs: number }> {
		if (documentIds.length === 0) return new Map();
		const rows = queryRows(
			this.db,
			`SELECT document_id, at, json_extract(detail, '$.toMs') AS to_ms FROM encounter e
        WHERE id = (SELECT id FROM encounter WHERE kind = 'played' AND document_id = e.document_id
                    ORDER BY at DESC, id DESC LIMIT 1)
          AND document_id IN (${documentIds.map(() => '?').join(', ')})`,
			documentIds
		);
		return new Map(
			rows.map((row) => [Number(row.document_id), { at: String(row.at), toMs: Number(row.to_ms) }])
		);
	}

	/** A hardcore session as recorded (spec 014): its document, plan and step records in order. */
	hardcoreSession(sessionId: number): {
		documentId: DocumentId;
		plan: Record<string, unknown>;
		steps: StepRecord[];
	} {
		const session = queryRows(this.db, 'SELECT document_id FROM session WHERE id = ?', [
			sessionId
		])[0];
		if (!session) throw new StorageFailure(`There is no session ${sessionId}.`);
		const rows = queryRows(
			this.db,
			`SELECT kind, detail FROM encounter
        WHERE session_id = ? AND kind IN ('hardcore-plan', 'hardcore-step')
        ORDER BY device_id, device_seq`,
			[sessionId]
		).map((row) => ({ kind: String(row.kind), detail: JSON.parse(String(row.detail)) }));
		const plan = rows.find((row) => row.kind === 'hardcore-plan');
		if (!plan) throw new StorageFailure(`Session ${sessionId} has no hardcore plan.`);
		return {
			documentId: Number(session.document_id),
			plan: plan.detail,
			steps: rows.filter((row) => row.kind === 'hardcore-step').map((row) => row.detail)
		};
	}

	/** Each word's place in general Chinese frequency (ADR-0039); unlisted words are absent. */
	frequencyRanks(lexemeIds: LexemeId[]): Map<LexemeId, number> {
		const ranks = new Map<LexemeId, number>();
		const unique = [...new Set(lexemeIds)];
		if (unique.length === 0) return ranks;
		for (const row of queryRows(
			this.db,
			`SELECT id, surface FROM lexeme WHERE id IN (${unique.map(() => '?').join(', ')})`,
			unique
		)) {
			const rank = this.frequency.get(String(row.surface));
			if (rank !== undefined) ranks.set(Number(row.id), rank);
		}
		return ranks;
	}

	/** How often each word occurs in each of these documents, for the library's shares. */
	wordOccurrences(documentIds: DocumentId[]): Map<DocumentId, Map<LexemeId, number>> {
		const found = new Map<DocumentId, Map<LexemeId, number>>();
		if (documentIds.length === 0) return found;
		const rows = queryRows(
			this.db,
			`SELECT document_id, lexeme_id, COUNT(*) AS n FROM token
        WHERE is_word = 1 AND document_id IN (${documentIds.map(() => '?').join(', ')})
        GROUP BY document_id, lexeme_id`,
			documentIds
		);
		for (const row of rows) {
			const id = Number(row.document_id);
			const words = found.get(id) ?? new Map<LexemeId, number>();
			words.set(Number(row.lexeme_id), Number(row.n));
			found.set(id, words);
		}
		return found;
	}

	/** In how many separate lines each word occurs in each of these documents: recurring words. */
	wordLines(documentIds: DocumentId[]): Map<DocumentId, Map<LexemeId, number>> {
		const found = new Map<DocumentId, Map<LexemeId, number>>();
		if (documentIds.length === 0) return found;
		const marks = documentIds.map(() => '?').join(', ');
		const texts = new Map(
			queryRows(
				this.db,
				`SELECT id, raw_content FROM document WHERE id IN (${marks})`,
				documentIds
			).map((row) => [Number(row.id), String(row.raw_content)])
		);
		// Line starts in code points, as token offsets count them.
		const breaks = new Map<DocumentId, number[]>();
		for (const [id, text] of texts) {
			const starts = [0];
			let at = 0;
			for (const character of text) {
				at++;
				if (character === '\n') starts.push(at);
			}
			breaks.set(id, starts);
		}
		const lineOf = (starts: number[], offset: number) => {
			let low = 0;
			let high = starts.length - 1;
			while (low < high) {
				const middle = (low + high + 1) >> 1;
				if (starts[middle] <= offset) low = middle;
				else high = middle - 1;
			}
			return low;
		};
		const seen = new Map<DocumentId, Map<LexemeId, Set<number>>>();
		const rows = queryRows(
			this.db,
			`SELECT document_id, lexeme_id, start FROM token WHERE is_word = 1 AND document_id IN (${marks})`,
			documentIds
		);
		for (const row of rows) {
			const id = Number(row.document_id);
			const words = seen.get(id) ?? new Map<LexemeId, Set<number>>();
			seen.set(id, words);
			const lexeme = Number(row.lexeme_id);
			const lines = words.get(lexeme) ?? new Set<number>();
			words.set(lexeme, lines);
			lines.add(lineOf(breaks.get(id) ?? [0], Number(row.start)));
		}
		for (const [id, words] of seen)
			found.set(id, new Map([...words].map(([lexeme, lines]) => [lexeme, lines.size])));
		return found;
	}

	listDocuments(): DocumentSummary[] {
		return queryRows(
			this.db,
			`SELECT id, title, created_at, LENGTH(raw_content) AS approximate_length
         FROM document
        WHERE removed_at IS NULL
        ORDER BY created_at DESC, id DESC`
		).map((row) => ({
			id: Number(row.id),
			title: String(row.title),
			createdAt: String(row.created_at),
			// SQLite's LENGTH counts characters for TEXT, which is what we want to show.
			characterCount: Number(row.approximate_length)
		}));
	}

	getDocument(id: DocumentId): StoredDocument {
		const rows = queryRows(this.db, 'SELECT * FROM document WHERE id = ?', [id]);
		if (rows.length === 0) throw new StorageFailure(`No document with id ${id}.`);
		const row = rows[0];

		const tokens = queryRows(
			this.db,
			'SELECT lexeme_id, start, end, is_word FROM token WHERE document_id = ? ORDER BY start',
			[id]
		).map((token) => ({
			start: Number(token.start),
			end: Number(token.end),
			isWord: Number(token.is_word) === 1,
			lexemeId: token.lexeme_id === null ? undefined : Number(token.lexeme_id)
		}));

		return {
			id: Number(row.id),
			rawContent: String(row.raw_content),
			contentType: String(row.content_type),
			language: String(row.language),
			analyzer: String(row.analyzer),
			analyzerVersion: String(row.analyzer_version),
			title: String(row.title),
			createdAt: String(row.created_at),
			tokens,
			...(row.upgrade_analyzer === null || row.upgrade_analyzer === undefined
				? {}
				: {
						upgrade: {
							analyzer: String(row.upgrade_analyzer),
							version: String(row.upgrade_version),
							through: Number(row.upgraded_through)
						}
					})
		};
	}

	/**
	 * Record a judgment the reader made about a word.
	 *
	 * Appends to the history *first*, then updates the projection — never the reverse (contract
	 * obligation 2). The history is the source of truth and `word_state` is a cache of a fold over
	 * it, so an interruption must be able to lose the cache and not the evidence. Both happen in
	 * one transaction, along with the device counter they depend on: allocating a sequence number
	 * outside it would leave a gap indistinguishable from a lost entry.
	 */
	assertState(lexemeId: LexemeId, asserted: string, occurrence?: Occurrence): void {
		transact(this.db, () => {
			const deviceId = deviceIdOf(this.db);
			const entry = assertion({
				lexemeId,
				asserted,
				deviceId,
				deviceSeq: nextDeviceSeq(this.db, deviceId),
				assertedAt: new Date().toISOString(),
				occurrence
			});

			this.appendEvent(entry);
			this.projectEntry(entry);
		});
	}

	/**
	 * Set a word's status by the reader's hand (spec 019): Retire, Ignore, or undoing either, which
	 * writes the earlier status back.
	 */
	setStatus(lexemeId: LexemeId, status: Status): void {
		transact(this.db, () => {
			this.appendStatusChange(lexemeId, status, 'reader');
			this.recomputeMemory([lexemeId]);
		});
	}

	/**
	 * Several statuses the reader chose at once, as `setStatus` writes each (Clean up cards, #59):
	 * one transaction, so a failure leaves none of them, and memory recomputed once.
	 */
	setStatuses(changes: { lexemeId: LexemeId; status: Status }[]): void {
		if (changes.length === 0) return;
		transact(this.db, () => {
			for (const { lexemeId, status } of changes)
				this.appendStatusChange(lexemeId, status, 'reader');
			this.recomputeMemory([...new Set(changes.map((c) => c.lexemeId))]);
		});
	}

	/** Every active word with its reading stability and frequency rank, for Clean up cards (#59). */
	cleanupWords(): CleanupWord[] {
		return queryRows(
			this.db,
			`SELECT l.id, l.surface, m.stability
         FROM word_status ws
         JOIN lexeme l ON l.id = ws.lexeme_id
         JOIN memory m ON m.lexeme_id = ws.lexeme_id AND m.skill = 'reading'
        WHERE ws.status = 'active'`
		).map((row) => {
			const form = String(row.surface);
			const rank = this.frequency.get(form);
			return {
				lexemeId: Number(row.id),
				form,
				stability: Number(row.stability),
				...(rank === undefined ? {} : { rank })
			};
		});
	}

	/** Each word's current status; a word without one is retired (FR-001). */
	getStatuses(lexemeIds: LexemeId[]): Map<LexemeId, Status> {
		const statuses = new Map<LexemeId, Status>(lexemeIds.map((id) => [id, 'retired']));
		const unique = [...new Set(lexemeIds)];
		if (unique.length === 0) return statuses;
		for (const row of queryRows(
			this.db,
			`SELECT lexeme_id, status FROM word_status
       WHERE lexeme_id IN (${unique.map(() => '?').join(', ')})`,
			unique
		))
			statuses.set(Number(row.lexeme_id), String(row.status) as Status);
		return statuses;
	}

	/**
	 * A word's status, whether the reader set it, and the status before its latest change: what the
	 * Retire and Ignore buttons show and what their undo writes back (FR-013, FR-014).
	 */
	statusDetail(lexemeId: LexemeId): { status: Status; byReader: boolean; before?: Status } {
		const changes = this.readStatusLog(lexemeId);
		const last = changes.at(-1);
		if (!last) return { status: 'retired', byReader: false };
		return {
			status: last.status,
			byReader: last.cause === 'reader',
			before: changes.at(-2)?.status ?? 'retired'
		};
	}

	/** Every status change, in history order. */
	readStatusLog(lexemeId?: LexemeId, since?: Since): StatusChange[] {
		return queryRows(
			this.db,
			`SELECT lexeme_id, status, cause, changed_at, device_id, device_seq FROM status_change
       ${lexemeId !== undefined ? 'WHERE lexeme_id = ?' : since ? 'WHERE device_id = ? AND device_seq > ?' : ''}
       ORDER BY device_id, device_seq`,
			lexemeId !== undefined ? [lexemeId] : since ? [since.deviceId, since.seq] : []
		).map((row) => ({
			lexemeId: Number(row.lexeme_id),
			status: String(row.status) as Status,
			cause: String(row.cause) as Cause,
			at: String(row.changed_at),
			deviceId: String(row.device_id),
			deviceSeq: Number(row.device_seq)
		}));
	}

	/** Rebuild `word_status` from the log: it must change nothing (the replay is the definition). */
	rebuildStatuses(): void {
		const replayed = replayStatuses(this.readStatusLog());
		transact(this.db, () => {
			run(this.db, 'DELETE FROM word_status');
			for (const change of replayed.values()) this.projectStatus(change.lexemeId, change.status);
		});
	}

	/** The log first, then its replay, in the caller's transaction with the device counter. */
	private appendStatusChange(lexemeId: LexemeId, status: Status, cause: Cause): void {
		validateStatusChange({ status, cause });
		const deviceId = deviceIdOf(this.db);
		run(
			this.db,
			`INSERT INTO status_change (lexeme_id, status, cause, changed_at, device_id, device_seq)
       VALUES (?, ?, ?, ?, ?, ?)`,
			[
				lexemeId,
				status,
				cause,
				new Date().toISOString(),
				deviceId,
				nextDeviceSeq(this.db, deviceId)
			]
		);
		this.projectStatus(lexemeId, status);
	}

	private projectStatus(lexemeId: LexemeId, status: Status): void {
		run(
			this.db,
			`INSERT INTO word_status (lexeme_id, status) VALUES (?, ?)
       ON CONFLICT (lexeme_id) DO UPDATE SET status = excluded.status`,
			[lexemeId, status]
		);
	}

	/**
	 * Update the stored state for one new event, which is all the log's fold does for one entry: the
	 * event's state, or none at all after a retraction (ADR-0024).
	 */
	private projectEntry(entry: HistoryEntry): void {
		const state = projectStates([entry]).get(entry.lexemeId);
		if (state) this.writeProjectedState(state);
		else run(this.db, 'DELETE FROM word_state WHERE lexeme_id = ?', [entry.lexemeId]);
		this.recomputeMemory([entry.lexemeId]);
	}

	/**
	 * Record how the reader says a form divides in one document, or with `parts` null that they take
	 * it back there (spec 004), and show it at every occurrence of the form in that document. Other
	 * documents are not touched: a correction holds where it was made (ADR-0049).
	 *
	 * Appended first and applied second, in one transaction, as with a mark. The rewrite reads the
	 * analyzer's own tokens rather than the corrected ones, so undoing a join finds the analyzer's
	 * split again without running the analyzer (FR-011).
	 */
	correct(language: string, form: string, parts: Part[] | null, occurrence: Occurrence): void {
		const problem = problemWith(form, parts ?? undefined);
		if (problem) throw new StorageFailure(`Cannot record that correction: ${problem}.`);

		transact(this.db, () => {
			const [document] = queryRows(this.db, 'SELECT raw_content FROM document WHERE id = ?', [
				occurrence.documentId
			]);
			if (!document)
				throw new StorageFailure(`No document with id ${occurrence.documentId} to correct.`);
			const before = this.libraryFingerprint();
			const deviceId = deviceIdOf(this.db);
			run(
				this.db,
				`INSERT INTO correction_event
           (language, form, parts, made_at, device_id, device_seq, document_id, from_offset, to_offset)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					language,
					form,
					parts ? JSON.stringify(parts) : null,
					new Date().toISOString(),
					deviceId,
					nextDeviceSeq(this.db, deviceId),
					occurrence.documentId,
					occurrence.fromOffset,
					occurrence.toOffset
				]
			);
			this.rewriteCorrected(occurrence.documentId, language, String(document.raw_content));
			this.carryCaughtUp(before);
		});
	}

	/**
	 * Re-applies each document's corrections to it, rewriting only documents whose words come out
	 * different. Run once the app opens: documents can hold words from an older rule (issue #2), and
	 * until ADR-0049 a correction applied in every document, so others still show it.
	 *
	 * In steps, so the worker is never held for long: documents from id `from` on, each in its own
	 * transaction, until `budgetMs` has passed. Returns where to continue (`next`, null at the end),
	 * or null when there was nothing to do. Background work, like re-derivation.
	 */
	reapplyCorrections(
		from = 0,
		budgetMs = Infinity
	): { rewritten: number; next: DocumentId | null } | null {
		const fingerprint = `${CORRECTIONS_PASS}|${this.libraryFingerprint()}`;
		if (this.caughtUp('corrections', fingerprint)) return null;
		const started = performance.now();
		const history = this.readCorrections();
		// Every form ever corrected, in any document: a document holding a form it has no rule for
		// may still show another document's rule.
		const forms = new Map<string, string[]>();
		for (const { language, form } of history) {
			const known = forms.get(language) ?? [];
			if (!known.includes(form)) forms.set(language, [...known, form]);
		}
		const documents = queryRows(
			this.db,
			'SELECT id, language, raw_content FROM document WHERE id >= ? ORDER BY id',
			[from]
		);
		let rewritten = 0;
		for (const row of documents) {
			const documentId = Number(row.id);
			if (performance.now() - started > budgetMs && documentId !== Number(documents[0].id))
				return { rewritten, next: documentId };
			const language = String(row.language);
			const raw = String(row.raw_content);
			if (!(forms.get(language) ?? []).some((form) => raw.includes(form))) continue;
			const rules = rulesInForce(history, language, documentId);
			const wanted = applyCorrections(codePointsOf(raw), this.analyzedTokens(documentId), rules)
				.map((token) => `${token.start}:${token.end}`)
				.join(',');
			const stored = queryRows(
				this.db,
				'SELECT start, end FROM token WHERE document_id = ? ORDER BY start',
				[documentId]
			)
				.map((token) => `${token.start}:${token.end}`)
				.join(',');
			if (wanted === stored) continue;
			transact(this.db, () => this.rewriteCorrected(documentId, language, raw));
			rewritten++;
		}
		this.markCaughtUp('corrections', fingerprint);
		return { rewritten, next: null };
	}

	/**
	 * What the catch-up passes read, in a few numbers: the corrections, and each document's analyzer,
	 * upgrade progress and removal. Every write of tokens changes one of them.
	 */
	private libraryFingerprint(): string {
		const [row] = queryRows(
			this.db,
			`SELECT (SELECT COUNT(*) || ':' || IFNULL(MAX(id), 0) FROM correction_event) AS corrections,
              (SELECT group_concat(id || ':' || analyzer || ':' || analyzer_version || ':'
                        || IFNULL(upgrade_analyzer, '') || ':' || IFNULL(upgrade_version, '') || ':'
                        || IFNULL(upgraded_through, '') || ':' || IFNULL(removed_at, ''), ',')
                 FROM (SELECT * FROM document ORDER BY id)) AS documents`
		);
		return `${row.corrections}|${row.documents ?? ''}`;
	}

	private caughtUp(pass: string, fingerprint: string): boolean {
		return (
			queryRows(this.db, 'SELECT 1 FROM catch_up WHERE name = ? AND fingerprint = ?', [
				pass,
				fingerprint
			]).length > 0
		);
	}

	private markCaughtUp(pass: string, fingerprint: string): void {
		run(this.db, 'INSERT OR REPLACE INTO catch_up (name, fingerprint) VALUES (?, ?)', [
			pass,
			fingerprint
		]);
	}

	private analyzedTokens(documentId: DocumentId): ResolvedToken[] {
		return queryRows(
			this.db,
			'SELECT start, end, is_word, lexeme_key FROM analyzed_token WHERE document_id = ? ORDER BY start',
			[documentId]
		).map((token) => ({
			start: Number(token.start),
			end: Number(token.end),
			isWord: Number(token.is_word) === 1,
			...(token.lexeme_key === null ? {} : { lexemeKey: String(token.lexeme_key) })
		}));
	}

	/**
	 * One document's tokens brought to the analyzer's under its corrections in force, touching only
	 * the rows that differ: a join or split changes a few words, and rewriting all of a long
	 * transcript's 9,000 took 2 s and wrote 2.4 MB on the phone (issue #57).
	 */
	private rewriteCorrected(documentId: DocumentId, language: string, raw: string): void {
		const rules = rulesInForce(this.readCorrections(), language, documentId);
		const wanted = applyCorrections(codePointsOf(raw), this.analyzedTokens(documentId), rules);
		const shape = (start: unknown, end: unknown, isWord: boolean, key: unknown) =>
			`${start}:${end}:${isWord ? 1 : 0}:${isWord ? key : ''}`;
		const stored = new Map(
			queryRows(
				this.db,
				`SELECT t.id, t.start, t.end, t.is_word, t.lexeme_id, l.surface FROM token t
           LEFT JOIN lexeme l ON l.id = t.lexeme_id WHERE t.document_id = ?`,
				[documentId]
			).map((row) => [
				shape(row.start, row.end, Number(row.is_word) === 1, row.surface),
				{ id: Number(row.id), lexemeId: row.lexeme_id === null ? null : Number(row.lexeme_id) }
			])
		);
		const missing = wanted.filter((token) => {
			const key = shape(token.start, token.end, token.isWord, token.lexemeKey);
			return !stored.delete(key);
		});
		// Only a word whose tokens moved can have a different memory: its exposures are its tokens
		// under a read or played stretch. All of them are recomputed, from their whole history, so
		// nothing a correction changed is left for the start-up sweeps (see `carryCaughtUp`).
		const moved = new Set<LexemeId>();
		for (const { id, lexemeId } of stored.values()) {
			run(this.db, 'DELETE FROM token WHERE id = ?', [id]);
			if (lexemeId !== null) moved.add(lexemeId);
		}
		const lexemes = new Map<string, LexemeId>();
		for (const token of missing) {
			let lexemeId: LexemeId | null = null;
			if (token.isWord && token.lexemeKey !== undefined) {
				lexemeId =
					lexemes.get(token.lexemeKey) ?? this.findOrCreateLexeme(language, token.lexemeKey);
				lexemes.set(token.lexemeKey, lexemeId);
				moved.add(lexemeId);
			}
			run(
				this.db,
				'INSERT INTO token (document_id, lexeme_id, start, end, is_word) VALUES (?, ?, ?, ?, ?)',
				[documentId, lexemeId, token.start, token.end, token.isWord ? 1 : 0]
			);
		}
		this.refreshMetWords(documentId);
		this.recomputeMemory(moved);
	}

	/**
	 * After a change that keeps every document and every word's memory consistent by itself (a
	 * correction), the start-up catch-up passes that were done stay done: re-marked under the new
	 * library fingerprint, so the next start does not re-check the library (4 s on the phone).
	 */
	private carryCaughtUp(before: string): void {
		const after = this.libraryFingerprint();
		for (const row of queryRows(this.db, 'SELECT name, fingerprint FROM catch_up')) {
			const fingerprint = String(row.fingerprint);
			if (!fingerprint.endsWith(before)) continue;
			this.markCaughtUp(
				String(row.name),
				fingerprint.slice(0, fingerprint.length - before.length) + after
			);
		}
	}

	/** Every correction and undo, in the order the reader made them. */
	readCorrections(since?: Since): Correction[] {
		return queryRows(
			this.db,
			`SELECT * FROM correction_event ${since ? 'WHERE device_id = ? AND device_seq > ?' : ''}
       ORDER BY device_id, device_seq`,
			since ? [since.deviceId, since.seq] : []
		).map((row) => ({
			language: String(row.language),
			form: String(row.form),
			...(row.parts === null ? {} : { parts: JSON.parse(String(row.parts)) as Part[] }),
			madeAt: String(row.made_at),
			deviceId: String(row.device_id),
			deviceSeq: Number(row.device_seq),
			userId: Number(row.user_id),
			...(row.document_id === null
				? {}
				: {
						occurrence: {
							documentId: Number(row.document_id),
							fromOffset: Number(row.from_offset),
							toOffset: Number(row.to_offset)
						}
					})
		}));
	}

	/**
	 * The corrections in force, most recent first, each with the document it holds in, whether or
	 * not that document still shows it (US3, ADR-0049).
	 */
	corrections(): {
		language: string;
		form: string;
		parts: string[];
		madeAt: string;
		documentId: DocumentId;
		title: string;
	}[] {
		const inForce = new Map<string, Correction>();
		for (const correction of this.readCorrections()) {
			if (!correction.occurrence) continue;
			const key = `${correction.occurrence.documentId}\u0000${correction.language}\u0000${correction.form}`;
			inForce.delete(key);
			if (correction.parts) inForce.set(key, correction);
		}
		const titles = new Map(
			queryRows(this.db, 'SELECT id, title FROM document').map((row) => [
				Number(row.id),
				String(row.title)
			])
		);
		return [...inForce.values()].reverse().map((correction) => ({
			language: correction.language,
			form: correction.form,
			parts: correction.parts!.map((part) => part.surface),
			madeAt: correction.madeAt,
			documentId: correction.occurrence!.documentId,
			title: titles.get(correction.occurrence!.documentId) ?? ''
		}));
	}

	/**
	 * Store an analyzer's tokens for `[from, through)` of a document, and beside them the tokens
	 * the reader sees: the same ones with the corrections in force applied. The one place tokens
	 * are written, so no path can store the one without the other.
	 */
	private storeTokens(
		documentId: DocumentId,
		language: string,
		rawContent: string,
		tokens: ResolvedToken[],
		from: number,
		through: number
	): void {
		run(this.db, 'DELETE FROM analyzed_token WHERE document_id = ? AND start >= ? AND start < ?', [
			documentId,
			from,
			Number.isFinite(through) ? through : Number.MAX_SAFE_INTEGER
		]);
		for (const token of tokens) {
			run(
				this.db,
				'INSERT INTO analyzed_token (document_id, start, end, is_word, lexeme_key) VALUES (?, ?, ?, ?, ?)',
				[documentId, token.start, token.end, token.isWord ? 1 : 0, token.lexemeKey ?? null]
			);
		}
		this.writeCorrected(documentId, language, rawContent, tokens, from, through);
	}

	private writeCorrected(
		documentId: DocumentId,
		language: string,
		rawContent: string,
		analyzed: ResolvedToken[],
		from: number,
		through: number
	): void {
		run(this.db, 'DELETE FROM token WHERE document_id = ? AND start >= ? AND start < ?', [
			documentId,
			from,
			Number.isFinite(through) ? through : Number.MAX_SAFE_INTEGER
		]);
		const rules = rulesInForce(this.readCorrections(), language, documentId);
		// One statement for every row, and each word looked up once: row by row, a 44 min transcript's
		// 9,000 tokens took 0.5 s on the laptop.
		const lexemes = new Map<string, LexemeId>();
		const insert = this.db.prepare(
			'INSERT INTO token (document_id, lexeme_id, start, end, is_word) VALUES (?, ?, ?, ?, ?)'
		);
		try {
			for (const token of applyCorrections(codePointsOf(rawContent), analyzed, rules)) {
				let lexemeId: LexemeId | null = null;
				if (token.isWord && token.lexemeKey !== undefined) {
					lexemeId =
						lexemes.get(token.lexemeKey) ?? this.findOrCreateLexeme(language, token.lexemeKey);
					lexemes.set(token.lexemeKey, lexemeId);
				}
				insert
					.bind([documentId, lexemeId, token.start, token.end, token.isWord ? 1 : 0])
					.stepReset();
			}
		} finally {
			insert.finalize();
		}
		this.refreshMetWords(documentId);
	}

	/**
	 * Begin a sitting with one document (spec 007). The session row is written once and never
	 * changed: its end is its last encounter, and the attention answer is an encounter of its own.
	 */
	startSession(documentId: DocumentId, modality: SessionKind): number {
		return transact(this.db, () => {
			const deviceId = deviceIdOf(this.db);
			run(
				this.db,
				`INSERT INTO session (document_id, modality, started_at, device_id, device_seq)
         VALUES (?, ?, ?, ?, ?)`,
				[documentId, modality, new Date().toISOString(), deviceId, nextDeviceSeq(this.db, deviceId)]
			);
			return lastInsertId(this.db);
		});
	}

	/**
	 * Append a batch of encounters to a session: all of them or none (ADR-0027). Each takes its
	 * place on the device counter status events use, so the whole history has one order.
	 */
	recordEncounters(sessionId: number, encounters: Encounter[]): void {
		transact(this.db, () => {
			const exists = queryRows(this.db, 'SELECT 1 FROM session WHERE id = ?', [sessionId]);
			if (exists.length === 0) throw new StorageFailure(`There is no session ${sessionId}.`);
			for (const encounter of encounters) this.appendEncounter(sessionId, encounter);
			this.recomputeMemory(this.touchedBy(sessionId, encounters));
		});
	}

	/**
	 * Take back a session: a test, or a sitting the reader does not want counted (ADR-0030). Nothing
	 * is removed; a `withdrawn` encounter joins it, and every word it touched is recomputed without it.
	 */
	withdrawSession(sessionId: number, reason: string): void {
		this.recordEncounters(sessionId, [
			{ kind: 'withdrawn', at: new Date().toISOString(), detail: { reason } }
		]);
	}

	/** Deleted documents whose sessions still count, newest first: what the reader can take back. */
	deletedWithHistory(): { id: DocumentId; title: string; sessions: number; lookups: number }[] {
		return queryRows(
			this.db,
			`SELECT d.id, d.title, COUNT(DISTINCT s.id) AS sessions,
              COUNT(CASE WHEN e.kind IN ('lookup', 'check') THEN 1 END) AS lookups
         FROM document d JOIN session s ON s.document_id = d.id
         LEFT JOIN encounter e ON e.session_id = s.id
        WHERE d.removed_at IS NOT NULL AND s.id NOT IN (${WITHDRAWN})
        GROUP BY d.id ORDER BY d.removed_at DESC`
		).map((row) => ({
			id: Number(row.id),
			title: String(row.title),
			sessions: Number(row.sessions),
			lookups: Number(row.lookups)
		}));
	}

	/** Every session in this document not yet withdrawn, withdrawn together (ADR-0030). */
	withdrawDocument(documentId: DocumentId, reason: string): void {
		// One transaction, and each word recomputed once however many sessions touched it. Through
		// withdrawSession, each nested a transaction in this one, which SQLite refuses.
		transact(this.db, () => {
			const touched = new Set<LexemeId>();
			for (const row of queryRows(
				this.db,
				`SELECT id FROM session WHERE document_id = ? AND id NOT IN (${WITHDRAWN})`,
				[documentId]
			)) {
				const withdrawal = { kind: 'withdrawn', at: new Date().toISOString(), detail: { reason } };
				this.appendEncounter(Number(row.id), withdrawal);
				for (const id of this.touchedBy(Number(row.id), [withdrawal])) touched.add(id);
			}
			this.recomputeMemory(touched);
		});
	}

	/**
	 * Record a flashcard grade (FR-007) and recompute the word's memory with it. `shown` is the
	 * sentence the card showed, so a later review can show another; `help` what else the card gave
	 * before the grade (#37, ADR-0042), recorded but not used by memory.
	 */
	recordReview(
		lexemeId: LexemeId,
		grade: number,
		shown: Occurrence | undefined,
		at: string = new Date().toISOString(),
		exampleKey?: string,
		help?: CardHelp
	): void {
		transact(this.db, () => {
			this.appendEncounter(null, {
				kind: 'review',
				at,
				lexemeId,
				...(shown
					? { documentId: shown.documentId, fromOffset: shown.fromOffset, toOffset: shown.toOffset }
					: {}),
				detail: { skill: 'reading', grade, ...(exampleKey ? { exampleKey } : {}), ...help }
			});
			this.recomputeMemory([lexemeId]);
		});
	}

	/**
	 * The words whose memory a batch of encounters can change (research R6): the word of a lookup,
	 * check or review, and for an attention answer every word the session's stretches covered
	 * (evidence-2 starts a memory for a word met untapped in an attentive session). English shown
	 * once the session is answered touches them too: it takes that credit back (evidence-3). Before
	 * the answer it needs nothing, as nothing was credited yet.
	 */
	private touchedBy(sessionId: number, encounters: Encounter[]): Set<LexemeId> {
		const touched = new Set<LexemeId>();
		for (const encounter of encounters) {
			if (encounter.lexemeId !== undefined) touched.add(encounter.lexemeId);
			if (encounter.kind === 'withdrawn')
				for (const row of queryRows(
					this.db,
					'SELECT DISTINCT lexeme_id FROM encounter WHERE session_id = ? AND lexeme_id IS NOT NULL',
					[sessionId]
				))
					touched.add(Number(row.lexeme_id));
			const shownAfterAnswer =
				(encounter.kind === 'translation' || encounter.kind === 'setting') &&
				queryRows(
					this.db,
					`SELECT 1 FROM encounter WHERE session_id = ? AND kind = 'attention' LIMIT 1`,
					[sessionId]
				).length > 0;
			if (encounter.kind !== 'attention' && encounter.kind !== 'withdrawn' && !shownAfterAnswer)
				continue;
			for (const row of queryRows(
				this.db,
				`SELECT DISTINCT t.lexeme_id FROM encounter e
         JOIN token t ON t.document_id = e.document_id
                     AND t.start < e.to_offset AND t.end > e.from_offset
         WHERE e.session_id = ? AND e.kind IN ('read', 'played') AND t.lexeme_id IS NOT NULL`,
				[sessionId]
			))
				touched.add(Number(row.lexeme_id));
		}
		return touched;
	}

	/**
	 * Where English was shown in each session of these exposure rows (helped.ts). `shared` carries
	 * the answers across the words of one run: every word re-read its whole document and sessions
	 * (half of Learning data's remaining time, measured 2026-10-15).
	 */
	private englishShown(rows: Row[], shared: HistoryRun): Map<number, Help> {
		const help = new Map<number, Help>();
		const lines = shared.lines;
		for (const row of rows) {
			const session = Number(row.session_id);
			if (help.has(session)) continue;
			const known = shared.help.get(session);
			if (known) {
				help.set(session, known);
				continue;
			}
			const documentId = Number(row.document_id);
			if (!lines.has(documentId)) {
				const raw = queryRows(this.db, 'SELECT raw_content FROM document WHERE id = ?', [
					documentId
				])[0]?.raw_content;
				lines.set(documentId, lineRangesOf(codePointsOf(String(raw ?? ''))));
			}
			const shown = queryRows(
				this.db,
				`SELECT kind, from_offset, to_offset, detail FROM encounter
         WHERE session_id = ? AND kind IN ('translation', 'setting') ORDER BY device_id, device_seq`,
				[session]
			).map((encounter) => ({
				kind: String(encounter.kind),
				...(encounter.from_offset === null ? {} : { fromOffset: Number(encounter.from_offset) }),
				...(encounter.to_offset === null ? {} : { toOffset: Number(encounter.to_offset) }),
				detail: JSON.parse(String(encounter.detail))
			}));
			help.set(session, helpOf(shown, lines.get(documentId)!));
			shared.help.set(session, help.get(session)!);
		}
		return help;
	}

	/**
	 * The parameters in force (spec 013, FR-009): the set the latest activation put in force; with
	 * none, or after a return to them, the latest Anki import's weights (or ts-fsrs's defaults).
	 * Latest by time, then device: a copy from another device must not win by its id.
	 */
	private inForce(): {
		id: string;
		set: ParameterSet | null;
		parameters?: FsrsParameters;
		strengths?: RuleStrengths;
	} {
		const activation = queryRows(
			this.db,
			`SELECT detail FROM encounter WHERE kind = 'fsrs-activation'
       ORDER BY at DESC, device_id DESC, device_seq DESC LIMIT 1`
		)[0];
		const set = activation
			? (JSON.parse(String(activation.detail)).set as ParameterSet | null)
			: null;
		if (set)
			return {
				id: set.id,
				set,
				parameters: {
					preset: `${set.model} ${set.id}`,
					weights: set.weights,
					retention: set.retention
				},
				strengths: set.strengths
			};
		const anki = this.ankiParameters();
		return { id: this.ankiBaselineId(anki), set: null, parameters: anki };
	}

	private ankiBaselineId(anki = this.ankiParameters()): string {
		return baselineSet(anki?.weights ?? [...default_w], anki?.retention ?? 0.9).id;
	}

	private currentParameters(): FsrsParameters | undefined {
		return this.inForce().parameters;
	}

	/** Which parameter set is in force; `set` is null while the Anki weights (or defaults) are. */
	parametersInForce(): { id: string; set: ParameterSet | null } {
		const { id, set } = this.inForce();
		return { id, set };
	}

	/**
	 * Put a fitted set in force (FR-012): an unaltered set fitted against the set in force now.
	 * Its verdict does not decide (the reader, 2026-10-07): Return undoes it exactly. Memory
	 * follows in the background sweep.
	 */
	applyParameters(value: unknown): void {
		checkParameterSet(value);
		const set = value as ParameterSet & { comparedWith?: unknown };
		if (set.comparedWith !== this.inForce().id)
			throw new Error(
				'This set was fitted against a different set than the one in force: fit again.'
			);
		transact(this.db, () =>
			this.appendEncounter(null, {
				kind: 'fsrs-activation',
				at: new Date().toISOString(),
				detail: { action: 'apply', set }
			})
		);
	}

	/** Return to a set that was in force before, or (`null`) to the Anki weights. Always allowed. */
	returnToParameters(id: string | null): void {
		const set =
			id === null
				? null
				: (this.parameterHistory().find((h) => h.set?.id === id)?.set ?? undefined);
		if (set === undefined) throw new Error('That set was never in force here.');
		transact(this.db, () =>
			this.appendEncounter(null, {
				kind: 'fsrs-activation',
				at: new Date().toISOString(),
				detail: { action: 'rollback', set }
			})
		);
	}

	/** Every change of the set in force, newest first. A return to the Anki weights has no set. */
	parameterHistory(): {
		at: string;
		action: 'apply' | 'rollback';
		id: string;
		set: ParameterSet | null;
	}[] {
		const anki = this.ankiBaselineId();
		return queryRows(
			this.db,
			`SELECT at, detail FROM encounter WHERE kind = 'fsrs-activation'
       ORDER BY at DESC, device_id DESC, device_seq DESC`
		).map((row) => {
			const { action, set } = JSON.parse(String(row.detail));
			return { at: String(row.at), action, id: set ? set.id : anki, set };
		});
	}

	/** The parameters the latest Anki import brought, or none (then ts-fsrs's defaults). */
	private ankiParameters(): FsrsParameters | undefined {
		const latest = queryRows(
			this.db,
			`SELECT detail FROM encounter WHERE kind = 'anki-parameters'
       ORDER BY at DESC, device_id DESC, device_seq DESC LIMIT 1`
		)[0];
		if (!latest) return undefined;
		const { preset, weights, retention } = JSON.parse(String(latest.detail));
		return { preset, weights, retention };
	}

	/** Read-only evaluation snapshot. Original encounters remain authoritative, including withdrawals. */
	tuningDataset(): TuningDataset {
		// Every word with an outcome to score (spec 013): a review, a tap, or a reading in a session
		// answered "every unknown word". Words met only otherwise could not be scored.
		const shared = newRun();
		const words = queryRows(
			this.db,
			`SELECT lexeme_id FROM encounter
			WHERE kind IN ('review', 'lookup', 'check') AND lexeme_id IS NOT NULL
			AND (session_id IS NULL OR session_id NOT IN (${WITHDRAWN}))
			UNION SELECT lexeme_id FROM (${ATTENTIVELY_SEEN})
			ORDER BY lexeme_id`
		).map((row) => {
			const id = Number(row.lexeme_id);
			const history = this.wordHistory(id, shared);
			return { id, history: { ...history, answers: [...history.answers] } };
		});
		return {
			format: 2,
			rule: RULE,
			scheduler: TUNING_SCHEDULER,
			exportedAt: new Date().toISOString(),
			parameters: this.currentParameters(),
			...(this.inForce().set ? { active: this.inForce().set! } : {}),
			words
		};
	}

	tuningAnalysis() {
		const data = this.tuningDataset();
		return { data, report: evaluateDataset(data) };
	}

	/** Everything in the history that bears on one word (contracts/evidence-rule.md). */
	private wordHistory(lexemeId: LexemeId, shared: HistoryRun = newRun()): WordHistory {
		const ordered = (row: Row) => ({
			deviceId: String(row.device_id),
			deviceSeq: Number(row.device_seq),
			at: String(row.at)
		});
		const marks: Mark[] = queryRows(
			this.db,
			`SELECT asserted, provenance, asserted_at AS at, device_id, device_seq
       FROM status_event WHERE lexeme_id = ?`,
			[lexemeId]
		).map((row) => ({
			...ordered(row),
			asserted: String(row.asserted),
			provenance: String(row.provenance)
		}));
		const optional = (row: Row) => ({
			...(row.session_id === null ? {} : { sessionId: Number(row.session_id) }),
			...(row.modality === null ? {} : { modality: String(row.modality) as SessionKind }),
			...(row.text_visible === null ? {} : { textVisible: row.text_visible === 1 })
		});
		const events: HistoryEvent[] = queryRows(
			this.db,
			`SELECT e.kind, e.session_id, s.modality, e.text_visible, e.detail, e.at, e.device_id, e.device_seq,
              e.document_id
       FROM encounter e LEFT JOIN session s ON s.id = e.session_id
       WHERE e.lexeme_id = ? AND e.kind IN ('lookup', 'check', 'review')
         AND (e.session_id IS NULL OR e.session_id NOT IN (${WITHDRAWN}))`,
			[lexemeId]
		).map((row) => ({
			...ordered(row),
			...optional(row),
			...(row.document_id === null ? {} : { documentId: Number(row.document_id) }),
			kind: String(row.kind),
			detail: JSON.parse(String(row.detail))
		}));
		// One exposure per session and text visibility, the earliest: the rule counts a word met in a
		// session at most once, and a session's every 5 s chunk covering the word made this the cost
		// of recomputing a busy word (measured 2026-09-27: 1.2 s a session at 20,000 encounters).
		// Grouped by occurrence too, so that whether English was shown over each one can be asked,
		// and when its sentence was seen before (issue #6). A withdrawn session's evidence counts for
		// nothing, but its sentences were still seen.
		const all = queryRows(
			this.db,
			`SELECT e.session_id, s.modality, s.document_id, e.text_visible, MIN(e.device_seq) AS device_seq,
              e.device_id, MIN(e.at) AS at, t.start, t."end",
              e.session_id IN (${WITHDRAWN}) AS withdrawn
       FROM token t
       JOIN encounter e ON e.document_id = t.document_id
                       AND e.from_offset < t.end AND e.from_offset > t.start - ${this.reach(lexemeId, shared)}
                       AND e.to_offset > t.start AND e.kind IN ('read', 'played')
       JOIN session s ON s.id = e.session_id
       WHERE t.lexeme_id = ?
       GROUP BY e.session_id, e.text_visible, e.device_id, t.start`,
			[lexemeId]
		);
		const rows = all.filter((row) => row.withdrawn === 0);
		const drilled = this.drillSightings(lexemeId, shared);
		const viewings = new Map<string, { session: number; at: number }[]>();
		for (const row of [...all, ...drilled]) {
			const occurrence = `${row.document_id} ${row.start}`;
			viewings.set(occurrence, [
				...(viewings.get(occurrence) ?? []),
				{ session: Number(row.session_id), at: Date.parse(String(row.at)) }
			]);
		}
		/** Days since this occurrence's sentence was last seen in another session, or undefined. */
		const rewatchDays = (row: Row) => {
			const at = Date.parse(String(row.at));
			const before = viewings
				.get(`${row.document_id} ${row.start}`)!
				.filter((v) => v.session !== Number(row.session_id) && v.at < at);
			if (before.length === 0) return undefined;
			return (at - Math.max(...before.map((v) => v.at))) / 86_400_000;
		};
		const helpIn = this.englishShown(rows, shared);
		const grouped = new Map<string, Exposure>();
		for (const row of rows) {
			const key = `${row.session_id} ${row.text_visible} ${row.device_id}`;
			const helped = isHelped(
				helpIn.get(Number(row.session_id))!,
				Number(row.start),
				Number(row.end)
			);
			const days = rewatchDays(row);
			const kept = grouped.get(key);
			if (!kept)
				grouped.set(key, {
					...ordered(row),
					...optional(row),
					documentId: Number(row.document_id),
					helped,
					...(days === undefined ? {} : { rewatchDays: days })
				} as Exposure);
			else {
				// Helped only if every occurrence was; the earliest stands for the group.
				kept.helped = kept.helped && helped;
				// Seen before only if every occurrence's sentence was; then the freshest one counts.
				if (days === undefined) delete kept.rewatchDays;
				else if (kept.rewatchDays !== undefined)
					kept.rewatchDays = Math.max(kept.rewatchDays, days);
				if (Number(row.device_seq) < kept.deviceSeq) Object.assign(kept, ordered(row));
			}
		}
		const exposures = [...grouped.values()];
		const answers = new Map<number, AttentionAnswer>();
		const sessions = [...new Set(exposures.map((exposure) => exposure.sessionId))];
		if (sessions.length > 0) {
			for (const row of queryRows(
				this.db,
				`SELECT session_id, detail FROM encounter
         WHERE kind = 'attention' AND session_id IN (${sessions.map(() => '?').join(',')})
         ORDER BY device_id, device_seq`,
				sessions
			))
				answers.set(Number(row.session_id), JSON.parse(String(row.detail)).answer);
		}
		return { marks, events, exposures, answers };
	}

	/**
	 * The bound on how far before a token a read or played range covering it can start: each
	 * document's longest such range, as a SQL expression on `t.document_id`.
	 *
	 * MAX_RANGE (1,000 code points) was the bound, so each of a word's tokens visited every range
	 * starting up to 1,000 code points earlier: in a video, every line of the last few minutes in
	 * every session. A video's ranges are lines (22 to 231 code points in the reader's library), and
	 * a range covering the token ends after it, so it starts no earlier than its own length before
	 * it: the same rows. Measured 2026-10-16 on the reader's backup (#1): every one of 5,720 words
	 * had identical rows, and answering a median session went from 1.4 s to 0.7 s on the laptop. A
	 * document with no such range when the run began keeps MAX_RANGE.
	 *
	 * Once a run for every document, which a run of a few words paid in full: every grade, tap and
	 * mark read every read and played range (issue #41). Such a run asks only of the word's documents.
	 */
	private reach(lexemeId: LexemeId, shared: HistoryRun): string {
		if (shared.few) return this.spanExpression([lexemeId]);
		shared.reach ??= this.spanExpression();
		return shared.reach;
	}

	/**
	 * Each document's longest read or played range, of these words' documents or of every one. For
	 * a few documents `+kind` keeps SQLite off the kind index, which walked every range ever read.
	 */
	private spanExpression(lexemeIds?: LexemeId[]): string {
		const spans = queryRows(
			this.db,
			`SELECT document_id, MAX(to_offset - from_offset) AS span FROM encounter
       WHERE ${lexemeIds ? '+kind' : 'kind'} IN ('read', 'played') AND document_id IS NOT NULL
       ${lexemeIds ? `AND document_id IN (SELECT document_id FROM token WHERE lexeme_id IN (${lexemeIds.map(() => '?').join(',')}))` : ''}
       GROUP BY document_id`,
			lexemeIds ?? []
		);
		return spans.length === 0
			? String(MAX_RANGE)
			: `(CASE t.document_id ${spans.map((row) => `WHEN ${Number(row.document_id)} THEN ${Number(row.span)}`).join(' ')} ELSE ${MAX_RANGE} END)`;
	}

	/**
	 * A line shown on a hardcore drill card was seen too (spec 014, FR-016), for every word on it: a
	 * sighting, never an exposure, since the drill's grade is its own evidence. Found for every word
	 * at once, once a run: per word it cost 1.1 ms (0.24 s of answering a 219-word session,
	 * 2026-10-16). The few drill reviews first, then their lines' tokens: joined the other way round,
	 * SQLite walked every review's document tokens (80 s of Learning data's 90 s, 2026-10-15).
	 *
	 * A run of a few words asks for each word alone, from the documents it is in (`+kind`: by the kind
	 * index SQLite read every review): for every word at once read every review's detail on each
	 * grade, 0.4 s of each card on the phone (issue #41).
	 * `t.start < d.last` follows from `t."end" <= d.last`, but only it ends the index range: without
	 * it each drilled line read its document's tokens to the end, more with every drill review.
	 */
	private drillSightings(lexemeId: LexemeId, shared: HistoryRun): Row[] {
		if (shared.few)
			return queryRows(
				this.db,
				`WITH drill AS MATERIALIZED (
           SELECT session_id, document_id, at,
                  json_extract(detail, '$.line[0]') AS first, json_extract(detail, '$.line[1]') AS last
           FROM encounter
           WHERE document_id IN (SELECT document_id FROM token WHERE lexeme_id = ?)
             AND +kind = 'review' AND json_extract(detail, '$.hardcore') IS NOT NULL)
         SELECT t.lexeme_id, d.session_id, d.document_id, d.at, t.start FROM drill d
         JOIN token t ON t.document_id = d.document_id AND t.start >= d.first AND t.start < d.last
                     AND t."end" <= d.last
         WHERE t.lexeme_id = ?`,
				[lexemeId, lexemeId]
			);
		if (shared.drilled === undefined) {
			shared.drilled = new Map();
			for (const row of queryRows(
				this.db,
				`WITH drill AS MATERIALIZED (
           SELECT session_id, document_id, at,
                  json_extract(detail, '$.line[0]') AS first, json_extract(detail, '$.line[1]') AS last
           FROM encounter WHERE kind = 'review' AND json_extract(detail, '$.hardcore') IS NOT NULL)
         SELECT t.lexeme_id, d.session_id, d.document_id, d.at, t.start FROM drill d
         JOIN token t ON t.document_id = d.document_id AND t.start >= d.first AND t.start < d.last
                     AND t."end" <= d.last
         WHERE t.lexeme_id IS NOT NULL`
			)) {
				const id = Number(row.lexeme_id);
				shared.drilled.set(id, [...(shared.drilled.get(id) ?? []), row]);
			}
		}
		return shared.drilled.get(lexemeId) ?? [];
	}

	/**
	 * Recompute these words' memory rows from their history, under the current rule (R6), and let
	 * each retired word become active if `activation` says so. Every caller holds a transaction.
	 */
	private recomputeMemory(lexemeIds: Iterable<LexemeId>): void {
		const { parameters, strengths } = this.inForce();
		const rule = ruleKey(parameters);
		const words = [...lexemeIds];
		const shared = newRun(words.length <= FEW_WORDS);
		const switchAt = this.switchPosition();
		for (const lexemeId of words) {
			run(this.db, 'DELETE FROM memory WHERE lexeme_id = ?', [lexemeId]);
			const { memory, trajectory } = memoryWithTrajectory(
				this.wordHistory(lexemeId, shared),
				parameters,
				strengths
			);
			if (switchAt) this.settleStatus(lexemeId, trajectory, switchAt);
			for (const [skill, m] of Object.entries(memory) as [Skill, Memory][]) {
				run(
					this.db,
					`INSERT INTO memory (lexeme_id, skill, stability, difficulty, state, last_at, due, reps,
             lapses, card, reviewed, seeded, rule)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					[
						lexemeId,
						skill,
						m.stability,
						m.difficulty,
						m.state,
						m.lastAt,
						m.due,
						m.reps,
						m.lapses,
						// `card` and `reviewed`: read only by the switch to statuses (spec 019, R6).
						0,
						0,
						m.seeded ?? null,
						rule
					]
				);
			}
		}
	}

	/**
	 * The one place a word becomes active (spec 019, FR-005): what `activation` decides from its
	 * reading trajectory and its status changes, appended in the caller's transaction.
	 */
	private settleStatus(lexemeId: LexemeId, trajectory: ReadingPoint[], switchAt: Position): void {
		const changes = this.readStatusLog(lexemeId);
		const last = changes.at(-1);
		const status = last?.status ?? 'retired';
		const retiredByReader =
			status === 'retired'
				? [...changes].reverse().find((c) => c.status === 'retired' && c.cause === 'reader')
				: undefined;
		const cause = activation({ status, lastChange: last, retiredByReader, switchAt, trajectory });
		if (cause) this.appendStatusChange(lexemeId, 'active', cause);
	}

	/**
	 * The switch to statuses (spec 019, research R4), once per library and recognised by its
	 * `status-switch` encounter: every word active under the old rule becomes active, and marks
	 * asserting `ignored`, `learning`, `known`, `unknown` or `retired` are deleted with any `(none)`
	 * that undid one. Memory is not recomputed here: the rule key changed, so the sweep does it.
	 */
	switchToStatuses(): void {
		if (this.switchPosition()) return;
		transact(this.db, () => this.runSwitch());
	}

	/** The switch's work, in the caller's transaction. */
	private runSwitch(): void {
		const { parameters, strengths } = this.inForce();
		// The old rule key for the same parameters: rows computed under it hold the old answer.
		const oldRule = ruleKey(parameters).replace(/^[^/]*\//, `${LEGACY_RULE}/`);
		const rows = new Map<LexemeId, Row[]>();
		for (const row of queryRows(this.db, 'SELECT * FROM memory'))
			rows.set(Number(row.lexeme_id), [...(rows.get(Number(row.lexeme_id)) ?? []), row]);
		const shared = newRun();
		let carried = 0;
		for (const lexemeId of this.wordsWithHistory()) {
			const own = rows.get(lexemeId) ?? [];
			const reading = own.find((row) => row.skill === 'reading');
			// A word's rows are always written together, under one rule. Codes: 1 card, 2 known, 3 set aside.
			const active = own.some((row) => row.rule === oldRule)
				? !!reading &&
					[1, 2].includes(Number(reading.card)) &&
					(reading.reviewed === 1 || reading.seeded !== null || reading.card === 2)
				: legacyActive(this.wordHistory(lexemeId, shared), parameters, strengths);
			if (!active) continue;
			this.appendStatusChange(lexemeId, 'active', 'carried-over');
			carried++;
		}

		const deleted: number[] = [];
		const previous = new Map<LexemeId, string>();
		for (const row of queryRows(
			this.db,
			'SELECT id, lexeme_id, asserted FROM status_event ORDER BY device_id, device_seq'
		)) {
			const lexemeId = Number(row.lexeme_id);
			const asserted = String(row.asserted);
			const before = previous.get(lexemeId);
			if (OLD_MARKS.has(asserted) || (asserted === RETRACTED && before && OLD_MARKS.has(before)))
				deleted.push(Number(row.id));
			previous.set(lexemeId, asserted);
		}
		for (const id of deleted) run(this.db, 'DELETE FROM status_event WHERE id = ?', [id]);
		run(this.db, 'DELETE FROM word_state');
		for (const state of projectStates(this.readHistory()).values()) this.writeProjectedState(state);

		this.appendEncounter(null, {
			kind: 'status-switch',
			at: new Date().toISOString(),
			detail: { carried, deletedMarks: deleted.length }
		});
	}

	/** Where the switch to statuses sits in the history; undefined before it has run. */
	private switchPosition(): Position | undefined {
		const row = queryRows(
			this.db,
			`SELECT device_id, device_seq FROM encounter WHERE kind = 'status-switch'
       ORDER BY device_id, device_seq LIMIT 1`
		)[0];
		return row && { deviceId: String(row.device_id), deviceSeq: Number(row.device_seq) };
	}

	/**
	 * Build memory for a history that has none, as a library from before spec 007 does: its marks
	 * and Anki imports were written before there was a memory table to keep in step.
	 */
	ensureMemory(): void {
		const counts = queryRows(
			this.db,
			'SELECT (SELECT COUNT(*) FROM memory) AS memory, (SELECT COUNT(*) FROM status_event) AS marks'
		)[0];
		if (Number(counts.memory) === 0 && Number(counts.marks) > 0) this.rebuildMemory();
	}

	/** Every word's memory from nothing (SC-007): after a restore, or to check the incremental rows. */
	rebuildMemory(): void {
		transact(this.db, () => {
			run(this.db, 'DELETE FROM memory');
			this.recomputeMemory(this.wordsWithHistory());
		});
	}

	/**
	 * Words whose memory was computed under another rule than the current one (Principle VIII): kept
	 * and shown until the sweep recomputes them, a batch at a time.
	 */
	staleMemory(limit: number): LexemeId[] {
		const rule = ruleKey(this.currentParameters());
		const stale = queryRows(
			this.db,
			'SELECT DISTINCT lexeme_id FROM memory WHERE rule != ? LIMIT ?',
			[rule, limit]
		).map((row) => Number(row.lexeme_id));
		if (stale.length > 0) return stale;
		// Words evidence-1 gave no memory and evidence-2 does: met untapped in an attentive session.
		// An ignored word never gets a row, so it is left out, or the sweep would find it forever;
		// so is a word met only under English that may have been shown (evidence-3 gives it nothing).
		// Every mark and attention answer recomputes its words, so only a new rule or new tokens can
		// leave one without memory: 1.75 s on the phone otherwise, at every start (issue #1).
		const fingerprint = `${rule}|${this.libraryFingerprint()}`;
		if (this.caughtUp('memory', fingerprint)) return [];
		const missing = queryRows(
			this.db,
			`SELECT lexeme_id FROM (${ATTENTIVELY_CREDITABLE})
        WHERE lexeme_id NOT IN (SELECT lexeme_id FROM memory)
          AND lexeme_id NOT IN (SELECT lexeme_id FROM word_state WHERE state = 'ignored')
        LIMIT ?`,
			[limit]
		).map((row) => Number(row.lexeme_id));
		if (missing.length === 0) this.markCaughtUp('memory', fingerprint);
		return missing;
	}

	/** Recompute these words' memory: one batch of the sweep. */
	refreshMemory(lexemeIds: LexemeId[]): void {
		transact(this.db, () => this.recomputeMemory(lexemeIds));
	}

	/**
	 * The words among a document's tokens starting in [from, to) that have a memory, or can gain one:
	 * those an attentive session covered (evidence-2).
	 */
	private memoryWordsIn(documentId: DocumentId, from: number, to: number): Set<LexemeId> {
		return new Set(
			queryRows(
				this.db,
				`SELECT DISTINCT t.lexeme_id FROM token t
         WHERE t.document_id = ? AND t.start >= ? AND t.start < ? AND t.lexeme_id IS NOT NULL
           AND (t.lexeme_id IN (SELECT lexeme_id FROM memory) OR EXISTS (
                SELECT 1 FROM encounter e
                  JOIN encounter a ON a.session_id = e.session_id AND a.kind = 'attention'
                                  AND json_extract(a.detail, '$.answer') = 'all'
                 WHERE e.document_id = t.document_id AND e.kind IN ('read', 'played')
                   AND e.from_offset < t.end AND e.from_offset > t.start - ${MAX_RANGE}
                   AND e.to_offset > t.start))`,
				[documentId, from, Number.isFinite(to) ? to : Number.MAX_SAFE_INTEGER]
			).map((row) => Number(row.lexeme_id))
		);
	}

	/** Every word the history says anything about: the only ones that can have a memory. */
	private wordsWithHistory(): LexemeId[] {
		return queryRows(
			this.db,
			`SELECT lexeme_id FROM status_event UNION
       SELECT lexeme_id FROM encounter WHERE lexeme_id IS NOT NULL UNION
       ${ATTENTIVELY_SEEN}`
		).map((row) => Number(row.lexeme_id));
	}

	private appendEncounter(sessionId: number | null, encounter: Encounter): void {
		validateEncounter(encounter);
		const deviceId = deviceIdOf(this.db);
		run(
			this.db,
			`INSERT INTO encounter
         (session_id, kind, lexeme_id, document_id, from_offset, to_offset, media_ms, speed,
          text_visible, detail, at, device_id, device_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[
				sessionId,
				encounter.kind,
				encounter.lexemeId ?? null,
				encounter.documentId ?? null,
				encounter.fromOffset ?? null,
				encounter.toOffset ?? null,
				encounter.mediaMs ?? null,
				encounter.speed ?? null,
				encounter.textVisible === undefined ? null : encounter.textVisible ? 1 : 0,
				JSON.stringify(encounter.detail ?? {}),
				encounter.at,
				deviceId,
				nextDeviceSeq(this.db, deviceId)
			]
		);
		this.keepMetWords(sessionId, encounter);
	}

	/** `met_word` follows an appended encounter (ADR-0051): a new stretch adds, a withdrawal redoes. */
	private keepMetWords(sessionId: number | null, encounter: Encounter): void {
		if (encounter.kind === 'withdrawn' && sessionId !== null) {
			for (const row of queryRows(
				this.db,
				'SELECT DISTINCT document_id FROM encounter WHERE session_id = ? AND document_id IS NOT NULL',
				[sessionId]
			))
				this.refreshMetWords(Number(row.document_id));
			return;
		}
		if (
			!MET_KINDS.includes(`'${encounter.kind}'`) ||
			encounter.documentId === undefined ||
			encounter.fromOffset === undefined ||
			encounter.toOffset === undefined
		)
			return;
		if (
			sessionId !== null &&
			queryRows(
				this.db,
				"SELECT 1 FROM encounter WHERE session_id = ? AND kind = 'withdrawn' LIMIT 1",
				[sessionId]
			).length > 0
		)
			return;
		run(
			this.db,
			`INSERT OR IGNORE INTO met_word (document_id, lexeme_id)
       SELECT DISTINCT document_id, lexeme_id FROM token
        WHERE document_id = ? AND start >= ? AND start <= ? AND end <= ? AND lexeme_id IS NOT NULL`,
			[encounter.documentId, encounter.fromOffset, encounter.toOffset, encounter.toOffset]
		);
	}

	/** One document's `met_word` rows again from its own encounters: after its tokens changed. */
	private refreshMetWords(documentId: DocumentId): void {
		run(this.db, 'DELETE FROM met_word WHERE document_id = ?', [documentId]);
		run(
			this.db,
			`INSERT INTO met_word (document_id, lexeme_id)
       SELECT document_id, lexeme_id FROM (${MET_WORD_PAIRS}) WHERE document_id = ?`,
			[documentId]
		);
	}

	/** All of `met_word` from the log: after a restore, or to check it. */
	rebuildMetWords(): void {
		transact(this.db, () => {
			run(this.db, 'DELETE FROM met_word');
			run(this.db, `INSERT INTO met_word (document_id, lexeme_id) ${MET_WORD_PAIRS}`);
		});
	}

	/**
	 * What this app's Taal share is computed from (spec 020, research R4), for moments from `from`
	 * on, outside withdrawn sessions: study time as Progress counts it, each of those sessions'
	 * latest look-up answer, Cards reviews, and drill grades.
	 */
	taalInputs(from: string): TaalInputs {
		const outsideWithdrawn = `(session_id IS NULL OR session_id NOT IN (${WITHDRAWN}))`;
		const studyTime = queryRows(
			this.db,
			`SELECT at, json_extract(detail,'$.durationMs') AS duration, session_id FROM encounter
			WHERE kind = 'study-time' AND at >= ? AND ${outsideWithdrawn}
			ORDER BY at, device_id, device_seq`,
			[from]
		).map((row) => ({
			at: String(row.at),
			durationMs: Number(row.duration),
			sessionId: row.session_id === null ? null : Number(row.session_id)
		}));
		const answers = queryRows(
			this.db,
			`SELECT s.session_id,
			(SELECT json_extract(a.detail,'$.answer') FROM encounter a
				WHERE a.session_id = s.session_id AND a.kind = 'attention'
				ORDER BY a.device_id DESC, a.device_seq DESC LIMIT 1) AS answer
			FROM (SELECT DISTINCT session_id FROM encounter
				WHERE kind = 'study-time' AND at >= ? AND session_id IS NOT NULL
				AND session_id NOT IN (${WITHDRAWN})) s
			ORDER BY s.session_id`,
			[from]
		)
			.filter((row) => row.answer !== null)
			.map((row) => ({
				sessionId: Number(row.session_id),
				answer: String(row.answer) as AttentionAnswer
			}));
		const cards = queryRows(
			this.db,
			`SELECT at FROM encounter WHERE kind = 'review' AND at >= ?
			AND json_extract(detail,'$.hardcore') IS NULL AND ${outsideWithdrawn}
			ORDER BY at, device_id, device_seq`,
			[from]
		).map((row) => ({ at: String(row.at) }));
		const drillGrades = queryRows(
			this.db,
			`SELECT at FROM encounter WHERE kind = 'review' AND at >= ?
			AND json_extract(detail,'$.hardcore') IS NOT NULL AND ${outsideWithdrawn}
			ORDER BY at, device_id, device_seq`,
			[from]
		).map((row) => ({ at: String(row.at) }));
		return { studyTime, answers, cards, drillGrades };
	}

	/** The latest sessions and what happened in them, newest first, for Diagnostics. */
	studyOverview(timeZone: string, now = new Date(), dayEndHour = 0): StudyOverview {
		// The whole history: the streak (#38) can reach back any number of weeks.
		const videos = new Map(
			queryRows(
				this.db,
				`SELECT s.id, (SELECT json_extract(g.detail,'$.mode') FROM encounter g
					WHERE g.session_id=s.id AND g.kind='engagement'
					ORDER BY g.device_id DESC,g.device_seq DESC LIMIT 1) AS mode
				FROM session s WHERE s.modality='media'`
			).map((row) => [
				Number(row.id),
				(row.mode === 'watched' || row.mode === 'listened' ? row.mode : 'other') as VideoWay
			])
		);
		const history: StudyTotal[] = queryRows(
			this.db,
			`SELECT CAST(unixepoch(at) / 900 AS INTEGER) AS quarter, session_id,
			SUM(kind = 'review') AS reviews,
			SUM(CASE WHEN kind = 'study-time' AND json_type(detail, '$.durationMs') IN ('integer', 'real')
				THEN MAX(0, MIN(60000, json_extract(detail, '$.durationMs'))) ELSE 0 END) AS ms
			FROM encounter
			WHERE kind IN ('study-time','review') AND unixepoch(at, 'subsec') <= ?
			AND (session_id IS NULL OR session_id NOT IN (${WITHDRAWN}))
			GROUP BY quarter, session_id`,
			[now.getTime() / 1000]
		).map((row) => ({
			at: new Date(Number(row.quarter) * 900_000).toISOString(),
			reviews: Number(row.reviews),
			durationMs: Number(row.ms),
			video: row.session_id === null ? undefined : videos.get(Number(row.session_id))
		}));
		const recent = this.studySessions(RECENT_SESSIONS);
		const resume = recent.find((s) => s.available);
		return {
			week: studyWeek(history, timeZone, now, dayEndHour),
			streak: studyStreak(history, timeZone, now, dayEndHour),
			recent,
			resume: resume
				? { documentId: resume.documentId, title: resume.title, modality: resume.modality }
				: null
		};
	}

	/**
	 * Sessions worth feedback, most recently active first; with `limit`, only among the sessions
	 * started last. Every session in full joins every encounter: 0.9 s on the phone (2026-12-04).
	 */
	studySessions(limit?: number): StudySession[] {
		return queryRows(
			this.db,
			`SELECT s.id, s.document_id, s.modality, s.started_at, d.title, d.removed_at,
			MAX(CASE WHEN e.kind NOT IN ('attention','engagement','withdrawn') THEN e.at END) AS last_at,
			SUM(CASE WHEN e.kind='study-time' THEN json_extract(e.detail,'$.durationMs') ELSE 0 END) AS activity_ms,
			SUM(CASE WHEN e.kind='played' THEN MAX(0,json_extract(e.detail,'$.toMs')-e.media_ms) ELSE 0 END) AS played_ms,
			MAX(CASE WHEN e.kind='session-end' THEN 1 ELSE 0 END) AS ended,
			(SELECT detail FROM encounter a WHERE a.session_id=s.id AND a.kind='attention' ORDER BY a.device_id DESC,a.device_seq DESC LIMIT 1) AS answer,
			(SELECT detail FROM encounter g WHERE g.session_id=s.id AND g.kind='engagement' ORDER BY g.device_id DESC,g.device_seq DESC LIMIT 1) AS engagement
			FROM session s JOIN document d ON d.id=s.document_id JOIN encounter e ON e.session_id=s.id
			WHERE s.id NOT IN (${WITHDRAWN})
			${limit === undefined ? '' : 'AND s.id IN (SELECT id FROM session ORDER BY id DESC LIMIT ?)'}
			GROUP BY s.id
			HAVING activity_ms >= ${FEEDBACK_AFTER_MS} OR played_ms >= ${FEEDBACK_AFTER_MS} OR answer IS NOT NULL OR engagement IS NOT NULL
			ORDER BY last_at DESC`,
			limit === undefined ? [] : [limit]
		).map((row) => ({
			id: Number(row.id),
			documentId: Number(row.document_id),
			title: String(row.title),
			modality: String(row.modality),
			startedAt: String(row.started_at),
			lastAt: String(row.last_at),
			activityMs: Number(row.activity_ms),
			ended: row.ended === 1,
			answered: row.answer !== null,
			answer: row.answer === null ? null : JSON.parse(String(row.answer)).answer,
			engagement: row.engagement === null ? null : engagementOf(String(row.engagement)),
			available: row.removed_at === null
		}));
	}

	recentEncounters(sessions = 3): RecentSession[] {
		return queryRows(
			this.db,
			`SELECT s.id, s.modality, s.started_at, d.title FROM session s
       JOIN document d ON d.id = s.document_id
       ORDER BY s.device_seq DESC LIMIT ?`,
			[sessions]
		).map((session) => ({
			title: String(session.title),
			modality: String(session.modality),
			startedAt: String(session.started_at),
			encounters: queryRows(
				this.db,
				`SELECT e.kind, l.surface, e.media_ms, e.speed, e.text_visible, e.detail, e.at
         FROM encounter e LEFT JOIN lexeme l ON l.id = e.lexeme_id
         WHERE e.session_id = ? ORDER BY e.device_seq`,
				[session.id]
			).map((row) => ({
				kind: String(row.kind),
				word: row.surface === null ? undefined : String(row.surface),
				mediaMs: row.media_ms === null ? undefined : Number(row.media_ms),
				speed: row.speed === null ? undefined : Number(row.speed),
				textVisible: row.text_visible === null ? undefined : row.text_visible === 1,
				detail: String(row.detail),
				at: String(row.at)
			}))
		}));
	}

	/**
	 * Keep the FSRS parameters an Anki import brought, unless they are the ones kept already. They
	 * live in the history, not in a setting, because every memory is recomputed from the history.
	 */
	private recordParameters(parameters: FsrsParameters, importId: string): boolean {
		const latest = queryRows(
			this.db,
			`SELECT detail FROM encounter WHERE kind = 'anki-parameters'
       ORDER BY at DESC, device_id DESC, device_seq DESC LIMIT 1`
		)[0];
		const kept = latest && (JSON.parse(String(latest.detail)) as FsrsParameters);
		const same =
			kept &&
			kept.preset === parameters.preset &&
			kept.retention === parameters.retention &&
			JSON.stringify(kept.weights) === JSON.stringify(parameters.weights);
		if (same) return false;
		this.appendEncounter(null, {
			kind: 'anki-parameters',
			at: new Date().toISOString(),
			detail: { ...parameters, importId }
		});
		return true;
	}

	/**
	 * Bring the reader's Anki words in (spec 006, ADR-0024): each word's Anki level as an ordinary
	 * judgment tagged with its import, in one transaction. What to write for each word is decided by
	 * `planImport`: never over the reader's own judgment, nothing for a word Anki has not changed.
	 */
	importAnki(file: AnkiExport): { set: number; keptOwn: string[]; unchanged: number } {
		return transact(this.db, () => {
			const plan = this.planAnki(file);
			// First, so the words below are computed under the parameters this import brought.
			const refitted = file.parameters
				? this.recordParameters(file.parameters, file.exportedAt)
				: false;
			const deviceId = deviceIdOf(this.db);
			const assertedAt = new Date().toISOString();
			for (const { word, level, provenance } of plan.set) {
				const entry = assertion({
					lexemeId: this.findOrCreateLexeme('zh', word),
					asserted: level,
					deviceId,
					deviceSeq: nextDeviceSeq(this.db, deviceId),
					assertedAt,
					provenance
				});
				this.appendEvent(entry);
				this.projectEntry(entry);
			}
			// New parameters change every word's memory, not only the words this import set.
			if (refitted) this.recomputeMemory(this.wordsWithHistory());
			return { set: plan.set.length, keptOwn: plan.keptOwn, unchanged: plan.unchanged };
		});
	}

	/** What `importAnki` would do, writing nothing: the preview the reader checks first (FR-010). */
	previewAnki(file: AnkiExport): { set: number; keptOwn: string[]; unchanged: number } {
		const plan = this.planAnki(file);
		return { set: plan.set.length, keptOwn: plan.keptOwn, unchanged: plan.unchanged };
	}

	/** Anki imports that still decide some word's state, newest first, with how many words each. */
	ankiImports(): { id: string; words: number }[] {
		const counts = new Map<string, number>();
		for (const row of queryRows(
			this.db,
			"SELECT provenance FROM word_state WHERE provenance LIKE 'anki %'"
		)) {
			const id = ankiImportOf(String(row.provenance))!;
			counts.set(id, (counts.get(id) ?? 0) + 1);
		}
		return [...counts].map(([id, words]) => ({ id, words })).sort((a, b) => (a.id < b.id ? 1 : -1));
	}

	private planAnki(file: AnkiExport) {
		const current = new Map(
			queryRows(
				this.db,
				`SELECT l.surface, s.state, s.provenance
             FROM word_state s JOIN lexeme l ON l.id = s.lexeme_id
            WHERE l.language = 'zh'`
			).map((row) => [
				String(row.surface),
				{ state: String(row.state), provenance: String(row.provenance) }
			])
		);
		return planImport(file, (word) => current.get(word));
	}

	/**
	 * Take an Anki import back (spec 006, FR-008): each word whose state is from that import gets the
	 * state it had just before the import, with that state's provenance, or a retraction if it had
	 * none. Appended, never deleted. Words the reader or a later import has changed since are left.
	 * Returns how many words it changed.
	 */
	undoAnkiImport(importId: string): number {
		return transact(this.db, () => {
			const history = inHistoryOrder(this.readHistory());
			const current = projectStates(history);
			const deviceId = deviceIdOf(this.db);
			const assertedAt = new Date().toISOString();
			let changed = 0;
			for (const [lexemeId, state] of current) {
				if (ankiImportOf(state.provenance) !== importId) continue;
				const own = history.filter((entry) => entry.lexemeId === lexemeId);
				const first = own.findIndex((entry) => ankiImportOf(entry.provenance) === importId);
				const before = projectStates(own.slice(0, first)).get(lexemeId);
				const entry = assertion({
					lexemeId,
					asserted: before?.state ?? RETRACTED,
					deviceId,
					deviceSeq: nextDeviceSeq(this.db, deviceId),
					assertedAt,
					provenance: before?.provenance ?? `anki ${importId} undo`
				});
				this.appendEvent(entry);
				this.projectEntry(entry);
				changed++;
			}
			return changed;
		});
	}

	/** The current state of each of these words, omitting any the reader never judged (FR-006b). */
	/**
	 * The words of these written forms that exist, and whether each was ever met: marked, given a
	 * memory, reviewed, or inside a read, played, lookup or check range (spec 015, Find videos). Read
	 * only: a candidate video is scored without becoming a document.
	 */
	wordsByForm(language: string, forms: string[]): Map<string, { id: LexemeId; met: boolean }> {
		const found = new Map<string, { id: LexemeId; met: boolean }>();
		const unique = [...new Set(forms)];
		if (unique.length === 0) return found;
		const rows = queryRows(
			this.db,
			`SELECT id, surface FROM lexeme WHERE language = ? AND surface IN (${unique.map(() => '?').join(', ')})`,
			[language, ...unique]
		);
		if (rows.length === 0) return found;
		const ids = rows.map((row) => Number(row.id));
		const list = ids.join(', ');
		const met = new Set(
			queryRows(
				this.db,
				`SELECT lexeme_id FROM (${ENCOUNTERED_WORDS}) WHERE lexeme_id IN (${list})
         UNION SELECT lexeme_id FROM status_event WHERE lexeme_id IN (${list})
         UNION SELECT lexeme_id FROM memory WHERE lexeme_id IN (${list})
         UNION SELECT lexeme_id FROM encounter WHERE kind = 'review' AND lexeme_id IN (${list})`
			).map((row) => Number(row.lexeme_id))
		);
		for (const row of rows)
			found.set(String(row.surface), { id: Number(row.id), met: met.has(Number(row.id)) });
		return found;
	}

	/**
	 * Words with a mark or a reading memory, and how often each occurs in the library: what a story
	 * may ask for (spec 016). Read only.
	 */
	vocabulary(): { id: LexemeId; form: string; count: number }[] {
		return queryRows(
			this.db,
			`SELECT l.id, l.surface, (SELECT count(*) FROM token t WHERE t.lexeme_id = l.id) AS n
       FROM lexeme l
       WHERE l.id IN (SELECT lexeme_id FROM memory WHERE skill = 'reading'
                      UNION SELECT lexeme_id FROM status_event)`
		).map((row) => ({ id: Number(row.id), form: String(row.surface), count: Number(row.n) }));
	}

	/**
	 * Every word with a memory or a mark, for the word list (issue #47), and the parameters its
	 * recall is computed with. One query per visit.
	 */
	wordList(): { words: WordListEntry[]; parameters?: FsrsParameters } {
		const words = new Map<LexemeId, WordListEntry>();
		for (const row of queryRows(
			this.db,
			`SELECT l.id, l.surface, ws.state AS mark, COALESCE(st.status, 'retired') AS status, m.*
         FROM lexeme l
         LEFT JOIN word_state ws ON ws.lexeme_id = l.id
         LEFT JOIN word_status st ON st.lexeme_id = l.id
         LEFT JOIN memory m ON m.lexeme_id = l.id
        WHERE l.id IN (SELECT lexeme_id FROM memory UNION SELECT lexeme_id FROM word_state
                       UNION SELECT lexeme_id FROM word_status)`
		)) {
			const id = Number(row.id);
			let word = words.get(id);
			if (!word) {
				word = { id, form: String(row.surface), status: String(row.status) as Status };
				if (row.mark !== null) word.mark = String(row.mark);
				words.set(id, word);
			}
			if (row.skill !== null) word[String(row.skill) as Skill] = memoryFromRow(row);
		}
		return { words: [...words.values()], parameters: this.inForce().parameters };
	}

	/** What only one word's detail needs: where it was met, and its marks in order. */
	wordDetail(lexemeId: LexemeId): WordDetail {
		const met = queryRows(
			this.db,
			`SELECT DISTINCT d.id, d.title FROM token t
         JOIN encounter e ON e.document_id = t.document_id
          AND e.from_offset <= t.start AND e.to_offset >= t."end"
          AND e.kind IN ('read', 'played', 'lookup', 'check')
          AND (e.session_id IS NULL OR e.session_id NOT IN (${WITHDRAWN}))
         JOIN document d ON d.id = t.document_id
        WHERE t.lexeme_id = ? ORDER BY d.id`,
			[lexemeId]
		).map((row) => ({ documentId: Number(row.id), title: String(row.title) }));
		const ankiExample =
			queryRows(
				this.db,
				`SELECT 1 FROM encounter WHERE kind = 'anki-example' AND lexeme_id = ? LIMIT 1`,
				[lexemeId]
			).length > 0;
		const marks = queryRows(
			this.db,
			`SELECT asserted, asserted_at, provenance FROM status_event
        WHERE lexeme_id = ? ORDER BY device_id, device_seq`,
			[lexemeId]
		).map((row) => ({
			asserted: String(row.asserted),
			at: String(row.asserted_at),
			provenance: String(row.provenance)
		}));
		return { met, ankiExample, marks };
	}

	getStates(lexemeIds: LexemeId[]): Map<LexemeId, WordState> {
		if (lexemeIds.length === 0) return new Map();

		const placeholders = lexemeIds.map(() => '?').join(', ');
		const rows = queryRows(
			this.db,
			`SELECT lexeme_id, state, provenance, user_id
         FROM word_state WHERE lexeme_id IN (${placeholders})`,
			lexemeIds
		);

		return new Map(
			rows.map((row) => [
				Number(row.lexeme_id),
				{
					lexemeId: Number(row.lexeme_id),
					state: String(row.state),
					provenance: String(row.provenance),
					userId: Number(row.user_id)
				}
			])
		);
	}

	/** Supplementary Anki context import never changes scheduling or creates reading evidence. */
	importCardExamples(values: unknown[]): number {
		if (!Array.isArray(values) || values.length > 30000) throw new Error('Invalid examples list.');
		const examples = values.map(checkedExample);
		return transact(this.db, () => {
			const latest = new Map<string, string>();
			for (const row of queryRows(
				this.db,
				"SELECT detail FROM encounter WHERE kind='anki-example' ORDER BY device_id,device_seq"
			)) {
				const data = JSON.parse(String(row.detail)) as AnkiExample;
				latest.set(data.key, JSON.stringify(data));
			}
			let count = 0;
			for (const example of examples) {
				const json = JSON.stringify(example);
				if (latest.get(example.key) === json) continue;
				this.appendEncounter(null, {
					kind: 'anki-example',
					at: new Date().toISOString(),
					lexemeId: this.findOrCreateLexeme('zh', example.word),
					detail: { ...example }
				});
				latest.set(example.key, json);
				count++;
			}
			return count;
		});
	}

	private ankiExample(lexemeId: LexemeId): CardSentence | undefined {
		const row = queryRows(
			this.db,
			"SELECT detail FROM encounter WHERE kind='anki-example' AND lexeme_id=? ORDER BY device_id DESC,device_seq DESC LIMIT 1",
			[lexemeId]
		)[0];
		if (!row) return;
		const e = checkedExample(JSON.parse(String(row.detail)));
		const wordFrom = [...e.text.slice(0, e.text.indexOf(e.word))].length;
		return {
			source: 'anki',
			sourceTitle: `Anki · ${e.profile}`,
			sourceKey: `anki:${e.key}`,
			available: true,
			text: e.text,
			from: 0,
			to: [...e.text].length,
			wordFrom,
			wordTo: wordFrom + [...e.word].length,
			line: 0,
			translation: e.translation,
			wordAudio: e.wordAudio,
			sentenceAudio: e.sentenceAudio
		};
	}

	/** Only retained, unwithdrawn encounter ranges qualify as a familiar Reader example. */
	cardSentence(lexemeId: LexemeId): CardSentence | undefined {
		const found = queryRows(
			this.db,
			`SELECT t.document_id,t.start,t.end,d.removed_at IS NOT NULL AS hidden FROM token t
          JOIN document d ON d.id=t.document_id
          WHERE t.lexeme_id=? AND ${ENCOUNTERED_TOKEN} ORDER BY t.document_id,t.start`,
			[lexemeId]
		).map((row) => ({
			documentId: Number(row.document_id),
			start: Number(row.start),
			end: Number(row.end),
			hidden: Number(row.hidden) === 1
		}));
		// A hidden document (deleted, or replaced by new subtitles) only when no visible one has it.
		const visible = found.filter((o) => !o.hidden);
		const occurrences = visible.length ? visible : found;
		if (!occurrences.length) return this.ankiExample(lexemeId);
		const at = (d: unknown, o: unknown) =>
			occurrences.findIndex((v) => v.documentId === Number(d) && v.start === Number(o));
		const last = queryRows(
			this.db,
			`SELECT document_id,from_offset FROM encounter WHERE lexeme_id=? AND kind='review' ORDER BY device_id DESC,device_seq DESC LIMIT 1`,
			[lexemeId]
		)[0];
		const first = queryRows(
			this.db,
			`SELECT document_id,from_offset FROM encounter WHERE lexeme_id=? AND kind='lookup' AND (session_id IS NULL OR session_id NOT IN (${WITHDRAWN})) ORDER BY device_id,device_seq LIMIT 1`,
			[lexemeId]
		)[0];
		const chosen = last
			? (Math.max(at(last.document_id, last.from_offset), -1) + 1) % occurrences.length
			: first
				? Math.max(at(first.document_id, first.from_offset), 0)
				: 0;
		const occurrence = occurrences[chosen];
		const doc = queryRows(this.db, 'SELECT raw_content,title,removed_at FROM document WHERE id=?', [
			occurrence.documentId
		])[0];
		const chars = codePointsOf(String(doc.raw_content));
		let from = occurrence.start,
			to = occurrence.end;
		while (from > 0 && chars[from - 1] !== '\n' && !SENTENCE_ENDS.has(chars[from - 1])) from--;
		while (to < chars.length && chars[to] !== '\n' && !SENTENCE_ENDS.has(chars[to - 1])) to++;
		let lineFrom = from,
			lineTo = to;
		while (lineFrom > 0 && chars[lineFrom - 1] !== '\n') lineFrom--;
		while (lineTo < chars.length && chars[lineTo] !== '\n') lineTo++;
		return {
			source: 'reader',
			sourceTitle: String(doc.title),
			sourceKey: `reader:${occurrence.documentId}:${occurrence.start}`,
			available: doc.removed_at === null,
			documentId: occurrence.documentId,
			from,
			to,
			text: chars.slice(from, to).join(''),
			wordFrom: occurrence.start - from,
			wordTo: occurrence.end - from,
			line: chars.slice(0, occurrence.start).filter((c) => c === '\n').length,
			lineText: chars.slice(lineFrom, lineTo).join(''),
			lineFrom,
			wordAudio: this.ankiExample(lexemeId)?.wordAudio
		};
	}

	/**
	 * Each word's rank in general frequency, 0 the most frequent (issue #5): new cards are picked by
	 * it. Set by the storage worker from the generated list; until then new cards keep their id order.
	 */
	private frequency = new Map<string, number>();

	setFrequency(words: readonly string[]): void {
		this.frequency = new Map(words.map((word, rank) => [word, rank]));
	}

	/** Today's reading cards in the order to show them (research R8), with each card's word. */
	cardsToday(cap: number, now: Date = new Date()): CardsToday {
		// Spec 019: active words, and the retired words the budget may pick (tapped at least once).
		const rows = queryRows(
			this.db,
			`SELECT m.*, l.surface, COALESCE(ws.status, 'retired') AS status,
              m.lexeme_id IN (${TAPPED_WORDS}) AS tapped
       FROM memory m JOIN lexeme l ON l.id = m.lexeme_id
       LEFT JOIN word_status ws ON ws.lexeme_id = m.lexeme_id
       WHERE m.skill = 'reading'
         AND (ws.status = 'active' OR (ws.status IS NULL OR ws.status = 'retired')
              AND m.lexeme_id IN (${TAPPED_WORDS}))`
		);
		// A card needs a sentence: an Anki word never met waits for one.
		const eligible = new Set(
			queryRows(this.db, ENCOUNTERED_WORDS).map((row) => Number(row.lexeme_id))
		);
		const readyRows = rows.filter((row) => eligible.has(Number(row.lexeme_id)));
		const rank = new Map<number, number>();
		for (const row of readyRows) {
			const at = this.frequency.get(String(row.surface));
			if (at !== undefined) rank.set(Number(row.lexeme_id), at);
		}
		const midnight = new Date(now);
		midnight.setHours(0, 0, 0, 0);
		// A drill is no first review: the budget is for words starting on Cards (ADR-0041).
		const firstReviewsToday = Number(
			queryRows(
				this.db,
				`SELECT COUNT(*) AS n FROM (
           SELECT MIN(at) AS first FROM encounter
            WHERE kind = 'review' AND json_extract(detail, '$.hardcore') IS NULL GROUP BY lexeme_id
         ) WHERE first >= ?`,
				[midnight.toISOString()]
			)[0].n
		);
		const queue = cardQueue(
			readyRows.map((row) => ({
				lexemeId: Number(row.lexeme_id),
				memory: memoryFromRow(row),
				status: String(row.status) as Status,
				tapped: row.tapped === 1
			})),
			{ rank, firstReviewsToday, cap, now }
		);
		return {
			queue,
			words: Object.fromEntries(rows.map((row) => [Number(row.lexeme_id), String(row.surface)])),
			counts: {
				due: queue.due.length,
				fresh: queue.fresh.length,
				awaitingContext: rows.length - readyRows.length
			}
		};
	}

	/**
	 * These words' memory in each skill, and the parameters today's recall is computed with
	 * (spec 007, research R7). Recall itself is not stored: it changes with the clock.
	 */
	getMemory(lexemeIds: LexemeId[]): {
		memory: Map<LexemeId, Partial<Record<Skill, Memory>>>;
		parameters?: FsrsParameters;
		/** The set in force's in-context noise; none under the Anki weights. */
		noise: Noise;
	} {
		const memory = new Map<LexemeId, Partial<Record<Skill, Memory>>>();
		const unique = [...new Set(lexemeIds)];
		if (unique.length > 0) {
			const rows = queryRows(
				this.db,
				`SELECT * FROM memory WHERE lexeme_id IN (${unique.map(() => '?').join(', ')})`,
				unique
			);
			for (const row of rows) {
				const id = Number(row.lexeme_id);
				const skills = memory.get(id) ?? {};
				skills[String(row.skill) as Skill] = memoryFromRow(row);
				memory.set(id, skills);
			}
		}
		const { set, parameters } = this.inForce();
		const noise = set
			? { falseSuccess: set.falseSuccess, falseFailure: set.falseFailure }
			: { falseSuccess: 0, falseFailure: 0 };
		return { memory, parameters, noise };
	}

	/**
	 * The whole history, in replay order.
	 *
	 * The contract sketches this as an `AsyncIterable`, for a history too large to hold at once.
	 * It is an array here: sqlite-wasm's API is synchronous, slice 0's history is bounded by how
	 * fast a person can tap, and an array is the readable shape (Principle VII). Streaming it is
	 * an internal change if a real collection ever needs one.
	 */
	readHistory(since?: Since): HistoryEntry[] {
		const rows = queryRows(
			this.db,
			`SELECT lexeme_id, asserted, asserted_at, device_id, device_seq,
              document_id, from_offset, to_offset, observed_pronunciation, provenance, user_id
         FROM status_event ${since ? 'WHERE device_id = ? AND device_seq > ?' : ''}`,
			since ? [since.deviceId, since.seq] : []
		);

		return inHistoryOrder(
			rows.map((row) =>
				assertion({
					lexemeId: Number(row.lexeme_id),
					asserted: String(row.asserted),
					assertedAt: String(row.asserted_at),
					deviceId: String(row.device_id),
					deviceSeq: Number(row.device_seq),
					provenance: String(row.provenance),
					userId: Number(row.user_id),
					occurrence:
						row.document_id === null
							? undefined
							: {
									documentId: Number(row.document_id),
									fromOffset: Number(row.from_offset),
									toOffset: Number(row.to_offset),
									...(row.observed_pronunciation === null
										? {}
										: { observedPronunciation: String(row.observed_pronunciation) })
								}
				})
			)
		);
	}

	/**
	 * Recompute every state from the history.
	 *
	 * This is the executable proof that `word_state` is derived rather than authoritative
	 * (contract obligation 3). Running it must change nothing; a test asserts exactly that. A
	 * projection nobody rebuilds is a claim, not a property.
	 */
	rebuildProjection(): void {
		const states = projectStates(this.readHistory());
		transact(this.db, () => {
			run(this.db, 'DELETE FROM word_state');
			for (const state of states.values()) this.writeProjectedState(state);
		});
	}

	private appendEvent(entry: HistoryEntry): void {
		run(
			this.db,
			`INSERT INTO status_event
         (lexeme_id, asserted, asserted_at, device_id, device_seq,
          document_id, from_offset, to_offset, observed_pronunciation, provenance, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[
				entry.lexemeId,
				entry.asserted,
				entry.assertedAt,
				entry.deviceId,
				entry.deviceSeq,
				entry.occurrence?.documentId ?? null,
				entry.occurrence?.fromOffset ?? null,
				entry.occurrence?.toOffset ?? null,
				entry.occurrence?.observedPronunciation ?? null,
				entry.provenance,
				entry.userId
			]
		);
	}

	private writeProjectedState(state: WordState): void {
		run(
			this.db,
			`INSERT INTO word_state (lexeme_id, state, provenance, user_id)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (lexeme_id) DO UPDATE
         SET state = excluded.state,
             provenance = excluded.provenance,
             user_id = excluded.user_id`,
			[state.lexemeId, state.state, state.provenance, state.userId]
		);
	}

	/**
	 * Everything the reader earned, and the inputs their documents came from, as a copy's body
	 * (ADR-0020). One read transaction, so events and states agree. Media subtitles and metadata live
	 * outside the database and are added by the caller.
	 *
	 * Refuses when the stored states are not the replay of the log: that means the database
	 * disagrees with its own history, and a copy of it would carry the disagreement forward.
	 */
	exportBody(app: string, createdAt: string): CopyBody {
		return transact(this.db, () => {
			const surfaces = new Map(
				queryRows(this.db, 'SELECT id, language, surface FROM lexeme').map((row) => [
					Number(row.id),
					{ language: String(row.language), surface: String(row.surface) }
				])
			);
			const word = (lexemeId: LexemeId) => surfaces.get(lexemeId)!;
			const history = this.readHistory();

			const stored = queryRows(
				this.db,
				'SELECT lexeme_id, state, provenance, user_id FROM word_state'
			);
			const replayed = projectStates(history);
			const agrees =
				stored.length === replayed.size &&
				stored.every((row) => {
					const state = replayed.get(Number(row.lexeme_id));
					return state?.state === row.state && state.provenance === row.provenance;
				});
			if (!agrees) {
				throw new StorageFailure('the stored word states are not the replay of their history');
			}
			const statusLog = this.readStatusLog();
			const statusReplay = replayStatuses(statusLog);
			const storedStatuses = queryRows(this.db, 'SELECT lexeme_id, status FROM word_status');
			if (
				storedStatuses.length !== statusReplay.size ||
				!storedStatuses.every(
					(row) => statusReplay.get(Number(row.lexeme_id))?.status === row.status
				)
			) {
				throw new StorageFailure('the stored word statuses are not the replay of their changes');
			}

			// One device in practice: `deviceIdOf` takes the first row unordered, which is only
			// unambiguous while there is one. A copy restores that device first either way.
			const devices = queryRows(this.db, 'SELECT id, next_seq FROM device').map((row) => ({
				id: String(row.id),
				nextSeq: Number(row.next_seq)
			}));

			return {
				format: FORMAT,
				app,
				createdAt,
				writer: devices[0]?.id ?? '',
				devices,
				documents: this.copyDocuments(),
				events: this.copyEvents(history, word),
				states: [...replayed.values()]
					.map((state) => ({
						...word(state.lexemeId),
						state: state.state,
						provenance: state.provenance,
						userId: state.userId
					}))
					.sort((a, b) =>
						a.language === b.language
							? a.surface < b.surface
								? -1
								: a.surface > b.surface
									? 1
									: 0
							: a.language < b.language
								? -1
								: 1
					),
				...this.exportEncounters(word),
				corrections: this.copyCorrections(this.readCorrections()),
				statuses: this.copyStatuses(statusLog, word)
			};
		});
	}

	/** A copy's events, words by surface (shared by full copies and increments). */
	private copyEvents(
		entries: HistoryEntry[],
		word: (lexemeId: LexemeId) => { language: string; surface: string }
	) {
		return entries.map((entry) => ({
			deviceId: entry.deviceId,
			deviceSeq: entry.deviceSeq,
			...word(entry.lexemeId),
			asserted: entry.asserted,
			assertedAt: entry.assertedAt,
			provenance: entry.provenance,
			userId: entry.userId,
			...(entry.occurrence
				? {
						documentId: entry.occurrence.documentId,
						from: entry.occurrence.fromOffset,
						to: entry.occurrence.toOffset,
						...(entry.occurrence.observedPronunciation === undefined
							? {}
							: { observedPronunciation: entry.occurrence.observedPronunciation })
					}
				: {})
		}));
	}

	private copyCorrections(corrections: Correction[]) {
		return corrections.map((correction) => ({
			deviceId: correction.deviceId,
			deviceSeq: correction.deviceSeq,
			language: correction.language,
			form: correction.form,
			...(correction.parts ? { parts: correction.parts } : {}),
			madeAt: correction.madeAt,
			userId: correction.userId,
			...(correction.occurrence
				? {
						documentId: correction.occurrence.documentId,
						from: correction.occurrence.fromOffset,
						to: correction.occurrence.toOffset
					}
				: {})
		}));
	}

	private copyStatuses(
		changes: StatusChange[],
		word: (lexemeId: LexemeId) => { language: string; surface: string }
	) {
		return changes.map((change) => ({
			deviceId: change.deviceId,
			deviceSeq: change.deviceSeq,
			...word(change.lexemeId),
			status: change.status,
			cause: change.cause,
			at: change.at,
			userId: 1
		}));
	}

	private copyDocuments() {
		return queryRows(
			this.db,
			`SELECT id, title, language, content_type, raw_content, created_at, removed_at
           FROM document ORDER BY id`
		).map((row) => ({
			id: Number(row.id),
			title: String(row.title),
			language: String(row.language),
			contentType: String(row.content_type),
			rawContent: String(row.raw_content),
			createdAt: String(row.created_at),
			...(row.removed_at === null ? {} : { removedAt: String(row.removed_at) })
		}));
	}

	/** Where a copy made now ends: the writer's last sequence number and every table's rows. */
	copyCursor(base: string, tip: string): CopyCursor {
		const writer = String(queryRows(this.db, 'SELECT id FROM device LIMIT 1')[0]?.id ?? '');
		const counts = Object.fromEntries(
			Object.entries(HISTORY_TABLES).map(([key, table]) => [
				key,
				Number(queryRows(this.db, `SELECT COUNT(*) AS n FROM ${table}`)[0].n)
			])
		) as unknown as CopyCounts;
		const seq = Math.max(
			0,
			...Object.values(HISTORY_TABLES).map((table) =>
				Number(
					queryRows(
						this.db,
						`SELECT COALESCE(MAX(device_seq), 0) AS s FROM ${table} WHERE device_id = ?`,
						[writer]
					)[0].s
				)
			)
		);
		return { base, tip, writer, seq, counts };
	}

	/** A full copy and the cursor an increment after it starts from (ADR-0048). */
	exportCopy(app: string, createdAt: string): { body: CopyBody; cursor: CopyCursor } {
		return { body: this.exportBody(app, createdAt), cursor: this.copyCursor(createdAt, createdAt) };
	}

	/**
	 * What was added since `cursor` (ADR-0048, after Sapling's event log), or null when the
	 * history no longer adds up to it — a row deleted, another device's rows restored — and only a
	 * full copy will do. Documents come whole, without media: the page sends the changed ones.
	 */
	exportIncrement(
		app: string,
		createdAt: string,
		cursor: CopyCursor
	): { increment: CopyIncrement; cursor: CopyCursor } | null {
		return transact(this.db, () => {
			const now = this.copyCursor(cursor.base, createdAt);
			if (now.writer !== cursor.writer) return null;
			const since = { deviceId: cursor.writer, seq: cursor.seq };
			// Surfaces of the words these rows name, not of all eleven thousand.
			const surfaces = new Map<LexemeId, { language: string; surface: string }>();
			const lookUp = (ids: Iterable<LexemeId>) => {
				const wanted = [...new Set(ids)].filter((id) => !surfaces.has(id));
				for (let i = 0; i < wanted.length; i += 500) {
					const chunk = wanted.slice(i, i + 500);
					for (const row of queryRows(
						this.db,
						`SELECT id, language, surface FROM lexeme WHERE id IN (${chunk.map(() => '?').join(',')})`,
						chunk
					))
						surfaces.set(Number(row.id), {
							language: String(row.language),
							surface: String(row.surface)
						});
				}
			};
			const word = (lexemeId: LexemeId) => surfaces.get(lexemeId)!;
			const history = inHistoryOrder(this.readHistory(since));
			const statuses = this.readStatusLog(undefined, since);
			lookUp([
				...history.map((entry) => entry.lexemeId),
				...statuses.map((change) => change.lexemeId),
				...queryRows(
					this.db,
					`SELECT lexeme_id FROM encounter
           WHERE device_id = ? AND device_seq > ? AND lexeme_id IS NOT NULL`,
					[since.deviceId, since.seq]
				).map((row) => Number(row.lexeme_id))
			]);
			const { sessions, encounters } = this.exportEncounters(word, since);
			const corrections = this.readCorrections(since);
			const added: CopyCounts = {
				events: history.length,
				sessions: sessions.length,
				encounters: encounters.length,
				corrections: corrections.length,
				statuses: statuses.length
			};
			const keys = Object.keys(HISTORY_TABLES) as (keyof CopyCounts)[];
			if (keys.some((key) => now.counts[key] !== cursor.counts[key] + added[key])) return null;

			const touched = [...new Set(history.map((entry) => entry.lexemeId))];
			const stored = new Map(
				touched.flatMap((id) =>
					queryRows(
						this.db,
						'SELECT lexeme_id, state, provenance, user_id FROM word_state WHERE lexeme_id = ?',
						[id]
					).map((row) => [id, row] as const)
				)
			);
			const documents = this.copyDocuments();
			return {
				increment: {
					format: FORMAT,
					kind: 'increment',
					app,
					createdAt,
					writer: cursor.writer,
					base: cursor.base,
					after: cursor.tip,
					devices: queryRows(this.db, 'SELECT id, next_seq FROM device').map((row) => ({
						id: String(row.id),
						nextSeq: Number(row.next_seq)
					})),
					documentIds: documents.map((d) => d.id),
					documents,
					events: this.copyEvents(history, word),
					states: touched
						.filter((id) => stored.has(id))
						.map((id) => {
							const row = stored.get(id)!;
							return {
								...word(id),
								state: String(row.state),
								provenance: String(row.provenance),
								userId: Number(row.user_id)
							};
						}),
					statesRemoved: touched.filter((id) => !stored.has(id)).map(word),
					sessions,
					encounters,
					corrections: this.copyCorrections(corrections),
					statuses: this.copyStatuses(statuses, word),
					counts: now.counts
				},
				cursor: now
			};
		});
	}

	/** Sessions and encounters for a copy (format 2), in history order, words by surface. */
	private exportEncounters(
		word: (lexemeId: LexemeId) => { language: string; surface: string },
		since?: Since
	) {
		const optional = <T>(key: string, value: T | null | undefined) =>
			value === null || value === undefined ? {} : { [key]: value };
		const sessions = queryRows(
			this.db,
			`SELECT device_id, device_seq, document_id, modality, started_at, user_id
       FROM session ${since ? 'WHERE device_id = ? AND device_seq > ?' : ''}
       ORDER BY device_id, device_seq`,
			since ? [since.deviceId, since.seq] : []
		).map((row) => ({
			deviceId: String(row.device_id),
			deviceSeq: Number(row.device_seq),
			documentId: Number(row.document_id),
			modality: String(row.modality),
			startedAt: String(row.started_at),
			userId: Number(row.user_id)
		}));
		const encounters = queryRows(
			this.db,
			`SELECT e.*, s.device_id AS s_device, s.device_seq AS s_seq
       FROM encounter e LEFT JOIN session s ON s.id = e.session_id
       ${since ? 'WHERE e.device_id = ? AND e.device_seq > ?' : ''}
       ORDER BY e.device_id, e.device_seq`,
			since ? [since.deviceId, since.seq] : []
		).map((row) => ({
			deviceId: String(row.device_id),
			deviceSeq: Number(row.device_seq),
			...(row.s_device === null
				? {}
				: { session: { deviceId: String(row.s_device), deviceSeq: Number(row.s_seq) } }),
			kind: String(row.kind),
			...(row.lexeme_id === null ? {} : word(Number(row.lexeme_id))),
			...optional('documentId', row.document_id === null ? null : Number(row.document_id)),
			...optional('from', row.from_offset === null ? null : Number(row.from_offset)),
			...optional('to', row.to_offset === null ? null : Number(row.to_offset)),
			...optional('mediaMs', row.media_ms === null ? null : Number(row.media_ms)),
			...optional('speed', row.speed === null ? null : Number(row.speed)),
			...optional('textVisible', row.text_visible === null ? null : row.text_visible === 1),
			detail: copyDetail(String(row.kind), JSON.parse(String(row.detail)), word),
			at: String(row.at),
			userId: Number(row.user_id)
		}));
		return { sessions, encounters };
	}

	/**
	 * Put a copy's earned data back, all or nothing (copy-format.md, Restoring).
	 *
	 * Refuses a library with any mark in it (FR-010). Documents are renumbered, since a library may
	 * already hold some, and events follow them. The device that wrote the copy carries on, so new
	 * marks continue its sequence. States are not taken from the copy but replayed from the restored
	 * log, then required to equal the copy's: that is FR-007's own definition, checked on every
	 * restore. Documents come back without tokens, stamped so that opening one re-derives it.
	 *
	 * Returns the new id of each copied document.
	 */
	restoreCopy(copy: CopyBody): Map<DocumentId, DocumentId> {
		const earned = queryRows(
			this.db,
			`SELECT (SELECT COUNT(*) FROM word_state) + (SELECT COUNT(*) FROM status_event)
            + (SELECT COUNT(*) FROM session) + (SELECT COUNT(*) FROM correction_event) AS n`
		);
		if (Number(earned[0].n) > 0) {
			throw new CopyRejected(
				'not-empty',
				'This library already has marked words or reading history, so restoring could overwrite newer work.'
			);
		}
		const documentIds = new Set(copy.documents.map((document) => document.id));
		const deviceIds = new Set(copy.devices.map((device) => device.id));
		const dangling = copy.events.find(
			(event) =>
				!deviceIds.has(event.deviceId) ||
				(event.documentId !== undefined && !documentIds.has(event.documentId))
		);
		const sessionKeys = new Set(
			copy.sessions.map((session) => `${session.deviceId}#${session.deviceSeq}`)
		);
		const danglingEncounter =
			copy.sessions.some(
				(session) => !deviceIds.has(session.deviceId) || !documentIds.has(session.documentId)
			) ||
			copy.encounters.some(
				(encounter) =>
					!deviceIds.has(encounter.deviceId) ||
					(encounter.documentId !== undefined && !documentIds.has(encounter.documentId)) ||
					(encounter.session !== undefined &&
						!sessionKeys.has(`${encounter.session.deviceId}#${encounter.session.deviceSeq}`))
			) ||
			copy.corrections.some(
				(correction) =>
					!deviceIds.has(correction.deviceId) ||
					(correction.documentId !== undefined && !documentIds.has(correction.documentId))
			);
		if (dangling || danglingEncounter) {
			throw new CopyRejected('references', 'The copy is inconsistent: a mark points at nothing.');
		}

		return transact(this.db, () => {
			// The empty library's own record of starting with statuses: the copy brings its history.
			run(this.db, `DELETE FROM encounter WHERE kind = 'status-switch'`);
			run(this.db, 'DELETE FROM device');
			const writerFirst = [...copy.devices].sort(
				(a, b) => Number(b.id === copy.writer) - Number(a.id === copy.writer)
			);
			for (const device of writerFirst) {
				run(this.db, 'INSERT INTO device (id, next_seq) VALUES (?, ?)', [
					device.id,
					device.nextSeq
				]);
			}

			const renumbered = new Map<DocumentId, DocumentId>();
			for (const document of copy.documents) {
				run(
					this.db,
					`INSERT INTO document
             (raw_content, content_type, language, analyzer, analyzer_version, title, created_at)
           VALUES (?, ?, ?, 'restored', '0', ?, ?)`,
					[
						document.rawContent,
						document.contentType,
						document.language,
						document.title,
						document.createdAt
					]
				);
				renumbered.set(document.id, lastInsertId(this.db));
				if (document.removedAt !== undefined)
					run(this.db, 'UPDATE document SET removed_at = ? WHERE id = ?', [
						document.removedAt,
						lastInsertId(this.db)
					]);
			}

			this.restoreEncounters(copy, renumbered);

			for (const correction of copy.corrections) {
				run(
					this.db,
					`INSERT INTO correction_event
             (language, form, parts, made_at, device_id, device_seq, document_id, from_offset,
              to_offset, user_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					[
						correction.language,
						correction.form,
						correction.parts ? JSON.stringify(correction.parts) : null,
						correction.madeAt,
						correction.deviceId,
						correction.deviceSeq,
						correction.documentId === undefined ? null : renumbered.get(correction.documentId)!,
						correction.from ?? null,
						correction.to ?? null,
						correction.userId
					]
				);
			}

			for (const event of copy.events) {
				this.appendEvent(
					assertion({
						lexemeId: this.findOrCreateLexeme(event.language, event.surface),
						asserted: event.asserted,
						assertedAt: event.assertedAt,
						deviceId: event.deviceId,
						deviceSeq: event.deviceSeq,
						provenance: event.provenance,
						userId: event.userId,
						occurrence:
							event.documentId === undefined
								? undefined
								: {
										documentId: renumbered.get(event.documentId)!,
										fromOffset: event.from!,
										toOffset: event.to!,
										...(event.observedPronunciation === undefined
											? {}
											: { observedPronunciation: event.observedPronunciation })
									}
					})
				);
			}

			const replayed = projectStates(this.readHistory());
			for (const state of replayed.values()) this.writeProjectedState(state);
			const expected = new Map(
				copy.states.map((state) => [`${state.language}\u0000${state.surface}`, state])
			);
			const matches =
				replayed.size === expected.size &&
				[...replayed.values()].every((state) => {
					const { language, surface } = queryRows(
						this.db,
						'SELECT language, surface FROM lexeme WHERE id = ?',
						[state.lexemeId]
					)[0];
					const want = expected.get(`${String(language)}\u0000${String(surface)}`);
					return want?.state === state.state && want.provenance === state.provenance;
				});
			if (!matches) {
				throw new CopyRejected(
					'states',
					'The copy is inconsistent: its marks do not match its history.'
				);
			}
			for (const change of copy.statuses) {
				const status = change.status as Status;
				const cause = change.cause as Cause;
				try {
					validateStatusChange({ status, cause });
				} catch (error) {
					throw new CopyRejected(
						'statuses',
						`The copy is inconsistent: ${(error as Error).message}`
					);
				}
				run(
					this.db,
					`INSERT INTO status_change (lexeme_id, status, cause, changed_at, device_id, device_seq, user_id)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
					[
						this.findOrCreateLexeme(change.language, change.surface),
						status,
						cause,
						change.at,
						change.deviceId,
						change.deviceSeq,
						change.userId
					]
				);
			}
			for (const change of replayStatuses(this.readStatusLog()).values())
				this.projectStatus(change.lexemeId, change.status);
			// A copy from before spec 019 switches now, as the phone did when it updated (FR-018).
			if (!this.switchPosition()) this.runSwitch();

			// Derived and never copied: rebuilt from what was just restored.
			run(this.db, 'DELETE FROM met_word');
			run(this.db, `INSERT INTO met_word (document_id, lexeme_id) ${MET_WORD_PAIRS}`);
			run(this.db, 'DELETE FROM memory');
			this.recomputeMemory(this.wordsWithHistory());
			return renumbered;
		});
	}

	/** Put a copy's sessions and encounters back exactly, sequence numbers included (format 2). */
	private restoreEncounters(copy: CopyBody, renumbered: Map<DocumentId, DocumentId>): void {
		const sessions = new Map<string, number>();
		for (const session of copy.sessions) {
			run(
				this.db,
				`INSERT INTO session (document_id, modality, started_at, device_id, device_seq, user_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
				[
					renumbered.get(session.documentId)!,
					session.modality,
					session.startedAt,
					session.deviceId,
					session.deviceSeq,
					session.userId
				]
			);
			sessions.set(`${session.deviceId}#${session.deviceSeq}`, lastInsertId(this.db));
		}
		for (const encounter of copy.encounters) {
			run(
				this.db,
				`INSERT INTO encounter
           (session_id, kind, lexeme_id, document_id, from_offset, to_offset, media_ms, speed,
            text_visible, detail, at, device_id, device_seq, user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					encounter.session
						? sessions.get(`${encounter.session.deviceId}#${encounter.session.deviceSeq}`)!
						: null,
					encounter.kind,
					encounter.surface === undefined
						? null
						: this.findOrCreateLexeme(encounter.language!, encounter.surface),
					encounter.documentId === undefined ? null : renumbered.get(encounter.documentId)!,
					encounter.from ?? null,
					encounter.to ?? null,
					encounter.mediaMs ?? null,
					encounter.speed ?? null,
					encounter.textVisible === undefined ? null : encounter.textVisible ? 1 : 0,
					JSON.stringify(
						restoredDetail(encounter.kind, encounter.detail, (language, surface) =>
							this.findOrCreateLexeme(language, surface)
						)
					),
					encounter.at,
					encounter.deviceId,
					encounter.deviceSeq,
					encounter.userId
				]
			);
		}
	}

	/**
	 * Find the lexeme this key belongs to, creating it if this is its first appearance.
	 *
	 * The key was decided by the language provider, never by this module (FR-009). The repository's
	 * only contribution is the surrogate id — which is precisely what makes the rule revisable:
	 * when it changes, accumulated marks stay attached to their ids (ADR-0002).
	 */
	findOrCreateLexeme(language: string, key: string): LexemeId {
		const existing = queryRows(
			this.db,
			'SELECT id FROM lexeme WHERE language = ? AND surface = ?',
			[language, key]
		);
		if (existing.length > 0) return Number(existing[0].id);

		run(this.db, 'INSERT INTO lexeme (language, surface) VALUES (?, ?)', [language, key]);
		return lastInsertId(this.db);
	}
}
