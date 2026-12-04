/**
 * The main thread's view of the database.
 *
 * Every method mirrors one on `Repository`, asynchronously. The repository itself is not here — it
 * runs inside the worker, synchronously, and is the same code the tests exercise directly. What
 * this file adds is only the crossing.
 */

import type { AnkiExport } from '../domain/anki';
import type { TuningDataset, TuningReport } from '../domain/tuning';
import type { StudyOverview, StudySession } from '../domain/study';
import type { ParameterSet } from '../domain/fit';
import type { Status } from '../domain/status';
import type { CleanupWord } from '../domain/cleanup';

import { RejectedInput } from '../content/types';
import type { CopyBody, CopyCursor, CopyIncrement } from '../backup/format';

/** Announced after anything the reader earned was written; the copy's scheduler listens (ADR-0020). */
export const EARNED_CHANGE = 'reader:earned-change';

function earned<T>(result: T): T {
	if (typeof window !== 'undefined') window.dispatchEvent(new Event(EARNED_CHANGE));
	return result;
}
import { StorageFailure } from './failures';
import { commitDatabaseBatch, loadDatabaseFile } from '../native';

/**
 * The native build's file operations, one after another for the life of the page: a fresh worker's
 * load waits behind every batch an earlier worker sent, and a batch that failed stops all later
 * ones, since each assumes the one before it landed (ADR-0047).
 */
let nativeChain: Promise<unknown> = Promise.resolve();
let nativeFailure: string | null = null;

function nativeStep(worker: Worker, step: () => Promise<void>): void {
	nativeChain = nativeChain
		.then(() => {
			if (nativeFailure) throw new Error(nativeFailure);
			return step();
		})
		.catch((error) => {
			nativeFailure ??= `The database file could not be written: ${String(error)}`;
			worker.postMessage({ kind: 'native-failed', message: nativeFailure } satisfies ToWorker);
		});
}
import type { TaalInputs } from '../domain/taal';
import type {
	CardSentence,
	CardsToday,
	DocumentSummary,
	RecentSession,
	StoredDocument,
	UpgradeBatch,
	WordDetail,
	WordListEntry
} from './repository';
import type { AnalyzerStamp, ResolvedToken } from '../analyzer/resolve';
import type { IngestedDocument } from '../content/types';
import type { DocumentId, HistoryEntry, LexemeId, Occurrence, WordState } from '../domain/types';
import type { Encounter, SessionKind, Skill } from '../domain/encounter';
import type { StepRecord } from '../domain/hardcore';
import type { CardHelp } from '../domain/card-help';
import type { Memory } from '../domain/memory';
import type { Part } from '../domain/corrections';
import type { FsrsParameters } from '../domain/anki';
import type { Noise } from '../domain/shares';

/** Words' memory per skill, and the parameters their recall is computed with. */
export interface WordMemory {
	memory: Map<LexemeId, Partial<Record<Skill, Memory>>>;
	parameters?: FsrsParameters;
	/** The set in force's in-context noise; none under the Anki weights. */
	noise?: Noise;
}
import type { Diagnostic, DiagnosticKind } from '../diagnostics/log';
import { explain, type Availability, type Explanation } from './availability';
import type { Call, Failure, Request, Response, ToWorker } from './protocol';

/** What an Anki import did, or would do (previewAnki). */
export interface AnkiResult {
	set: number;
	keptOwn: string[];
	unchanged: number;
}

export class RepositoryClient {
	private worker!: Worker;
	private readonly pending = new Map<
		number,
		{ call: Call; resolve: (value: unknown) => void; reject: (error: unknown) => void }
	>();
	private nextId = 1;
	/** When the last outstanding call was answered: what `whenQuiet` measures from. */
	private quietSince = performance.now();
	private readonly watchers = new Set<(state: Availability) => void>();

	/**
	 * Whether this copy can save, as last reported by the worker.
	 *
	 * Pushed rather than polled, so the interface can say "this window cannot save" the moment it
	 * becomes true. It starts as `acquiring` because that is what the worker starts as, and because
	 * an interface that assumed `holding` before hearing otherwise would show a library it has not
	 * read yet.
	 */
	availability: Availability = { kind: 'acquiring', remembering: false };

	/**
	 * Whether the worker has already been replaced during the current run of bad luck.
	 *
	 * Reset every time the lease is actually held, so each new episode gets one free recovery and
	 * no episode can loop.
	 */
	private replacedOnce = false;

	constructor() {
		this.begin();
	}

	/**
	 * Start a worker, or start a fresh one.
	 *
	 * Replacing the worker is the only reliable way back from a failed handover, and the reason is
	 * a limitation rather than a preference. When one copy tries to reacquire the storage while
	 * another still holds the files, `unpauseVfs()` resolves without re-registering the VFS and
	 * leaves the pool unusable — and it cannot be reinstalled, because
	 * `installOpfsSAHPoolVfs` returns the same promise for the same pool name for the life of the
	 * module instance. A new worker is a new module instance, which is a new pool.
	 *
	 * Measured rather than assumed: pausing and unpausing works perfectly when nothing else is
	 * competing, and poisons the pool when something is.
	 */
	private begin(): void {
		const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
		this.worker = worker;

		this.worker.onmessage = (event: MessageEvent<Response>) => {
			const message = event.data;
			// Before the replaced-worker check: a batch a replaced worker sent is still a commit.
			if (message.kind === 'native-commit') {
				nativeStep(worker, () => commitDatabaseBatch(message.batch));
				return;
			}
			if (message.kind === 'native-load') {
				nativeStep(worker, async () => {
					const bytes = await loadDatabaseFile();
					worker.postMessage({ kind: 'native-loaded', bytes } satisfies ToWorker, [bytes]);
				});
				return;
			}
			// A replaced worker's last replies would otherwise settle the calls resent to its successor.
			if (worker !== this.worker) return;
			if (message.kind === 'availability') {
				this.availability = message.state;
				for (const watch of this.watchers) watch(message.state);

				if (message.state.kind === 'holding') this.replacedOnce = false;
				// One automatic recovery per episode. This is not the background polling FR-015a
				// forbids: it happens once, in response to an attempt the reader's own action or
				// their return to the app started, and then stops until they do something else.
				else if (message.state.kind === 'refused' && !this.replacedOnce) this.replace();
				return;
			}

			const waiting = this.pending.get(message.id);
			if (!waiting) return;
			this.pending.delete(message.id);
			if (this.pending.size === 0) this.quietSince = performance.now();

			if (message.kind === 'result') waiting.resolve(message.value);
			else waiting.reject(rebuild(message.error));
		};

		// A worker that dies takes every outstanding call with it. Failing them explicitly is the
		// difference between an error the reader can read and a screen that waits forever.
		this.worker.onerror = (event) => {
			this.abandonPending(new StorageFailure(`The storage worker stopped: ${event.message}`));
		};
	}

	/**
	 * Swap in a fresh worker, and hand it the calls the old one was still holding.
	 *
	 * Sent again rather than failed: a worker is replaced only after it was refused the storage, so
	 * it never ran them, and resending cannot do anything twice. Failing them left a page that had
	 * loaded during a slow handover on "Reading…" until it was reloaded (2026-09-27).
	 */
	private replace(): void {
		this.replacedOnce = true;
		this.worker.terminate();
		this.begin();
		for (const [id, { call }] of this.pending) {
			this.worker.postMessage({ id, ...call } satisfies Request);
		}
	}

	/**
	 * A worker that has gone takes every outstanding call with it. Failing them explicitly is the
	 * difference between an error the reader can read and a screen that waits forever.
	 */
	private abandonPending(error: Error): void {
		for (const [, waiting] of this.pending) waiting.reject(error);
		this.pending.clear();
	}

	/** Called whenever the answer to "can this copy save?" changes. Returns an unsubscribe. */
	watch(observer: (state: Availability) => void): () => void {
		this.watchers.add(observer);
		observer(this.availability);
		return () => this.watchers.delete(observer);
	}

	/** What to tell the reader, when there is something to tell them. FR-013. */
	get refusal(): Explanation | undefined {
		return this.availability.kind === 'refused' ? explain(this.availability.cause) : undefined;
	}

	/** The page telling the worker whether anyone is looking at this copy. Drives the lease. */
	setVisible(visible: boolean): void {
		this.worker.postMessage({ kind: 'visibility', visible } satisfies ToWorker);
	}

	/**
	 * The on-demand control from FR-015: try storage again, now, because the reader asked.
	 *
	 * A fresh worker rather than a message, when the current one has already given up. Asking a
	 * poisoned pool to try again has no effect, which would make the control a lie.
	 */
	retry(): void {
		if (this.availability.kind === 'refused') this.replace();
		else this.worker.postMessage({ kind: 'retry' } satisfies ToWorker);
	}

	/**
	 * Resolves once no call has been waiting for `quietMs`. The worker answers one call at a time, so
	 * background work started earlier holds up every screen's own calls: the start-up catch-up kept
	 * the library waiting 3 s on the phone (issue #1).
	 */
	async whenQuiet(quietMs: number): Promise<void> {
		for (;;) {
			const quietFor = this.pending.size === 0 ? performance.now() - this.quietSince : 0;
			if (quietFor >= quietMs) return;
			await new Promise((resolve) => setTimeout(resolve, Math.max(100, quietMs - quietFor)));
		}
	}

	private call<T>(call: Call): Promise<T> {
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			this.pending.set(id, { call, resolve: resolve as (value: unknown) => void, reject });
			this.worker.postMessage({ id, ...call } satisfies Request);
		});
	}

	listDocuments(): Promise<DocumentSummary[]> {
		return this.call({ method: 'listDocuments', args: [] });
	}

	getDocument(id: number): Promise<StoredDocument> {
		return this.call({ method: 'getDocument', args: [id] });
	}

	saveDocument(
		document: IngestedDocument,
		tokens: ResolvedToken[],
		analyzer: AnalyzerStamp
	): Promise<number> {
		return this.call<number>({ method: 'saveDocument', args: [document, tokens, analyzer] }).then(
			earned
		);
	}

	/**
	 * Re-derivation's only write. Not a reader change: see the worker's READER_CHANGES.
	 */
	replaceTokens(
		documentId: number,
		tokens: ResolvedToken[],
		analyzer: AnalyzerStamp
	): Promise<void> {
		return this.call({ method: 'replaceTokens', args: [documentId, tokens, analyzer] });
	}

	/**
	 * One instalment of an upgrade, durable the moment it returns (ADR-0016).
	 *
	 * Not a reader change either, for the same reason `replaceTokens` is not: see the worker's
	 * READER_CHANGES. Without the lease it simply fails and the sweep stops, leaving the document
	 * exactly as far along as its last batch got it.
	 */
	advanceUpgrade(documentId: number, batch: UpgradeBatch, upgrade: AnalyzerStamp): Promise<void> {
		return this.call({ method: 'advanceUpgrade', args: [documentId, batch, upgrade] });
	}

	staleDocumentIds(analyzerName: string, analyzerVersion: string): Promise<number[]> {
		return this.call({ method: 'staleDocumentIds', args: [analyzerName, analyzerVersion] });
	}

	assertState(lexemeId: LexemeId, asserted: string, occurrence?: Occurrence): Promise<void> {
		return this.call<void>({ method: 'assertState', args: [lexemeId, asserted, occurrence] }).then(
			earned
		);
	}

	/** Words by written form, and whether each was met: read only (spec 015). */
	wordsByForm(
		language: string,
		forms: string[]
	): Promise<Map<string, { id: LexemeId; met: boolean }>> {
		return this.call({ method: 'wordsByForm', args: [language, forms] });
	}

	/** Words with a mark or a reading memory, with their library counts: read only (spec 016). */
	vocabulary(): Promise<{ id: LexemeId; form: string; count: number }[]> {
		return this.call({ method: 'vocabulary', args: [] });
	}

	wordList(): Promise<{ words: WordListEntry[]; parameters?: FsrsParameters }> {
		return this.call({ method: 'wordList', args: [] });
	}

	wordDetail(lexemeId: LexemeId): Promise<WordDetail> {
		return this.call({ method: 'wordDetail', args: [lexemeId] });
	}

	/** Retire, Ignore, or undo either (spec 019). */
	setStatus(lexemeId: LexemeId, status: Status): Promise<void> {
		return this.call<void>({ method: 'setStatus', args: [lexemeId, status] }).then(earned);
	}

	/** Several at once, in one transaction (Clean up cards, #59). */
	setStatuses(changes: { lexemeId: LexemeId; status: Status }[]): Promise<void> {
		return this.call<void>({ method: 'setStatuses', args: [changes] }).then(earned);
	}

	/** Every active word with its reading stability and frequency rank (#59). Read only. */
	cleanupWords(): Promise<CleanupWord[]> {
		return this.call({ method: 'cleanupWords', args: [] });
	}

	/** Each word's status; retired when it has none. */
	getStatuses(lexemeIds: LexemeId[]): Promise<Map<LexemeId, Status>> {
		return this.call({ method: 'getStatuses', args: [lexemeIds] });
	}

	/** A word's status, whether the reader set it, and what it was before, for undo. */
	statusDetail(
		lexemeId: LexemeId
	): Promise<{ status: Status; byReader: boolean; before?: Status }> {
		return this.call({ method: 'statusDetail', args: [lexemeId] });
	}

	getStates(lexemeIds: LexemeId[]): Promise<Map<LexemeId, WordState>> {
		// A Map survives structuredClone intact, so it arrives as a Map rather than as an object.
		return this.call({ method: 'getStates', args: [lexemeIds] });
	}

	deletedWithHistory(): Promise<
		{ id: DocumentId; title: string; sessions: number; lookups: number }[]
	> {
		return this.call({ method: 'deletedWithHistory', args: [] });
	}

	withdrawDocument(documentId: DocumentId, reason: string): Promise<void> {
		return this.call({ method: 'withdrawDocument', args: [documentId, reason] });
	}

	playedThrough(documentIds: DocumentId[]): Promise<Map<DocumentId, number>> {
		return this.call({ method: 'playedThrough', args: [documentIds] });
	}

	lastPlayed(documentIds: DocumentId[]): Promise<Map<DocumentId, { at: string; toMs: number }>> {
		return this.call({ method: 'lastPlayed', args: [documentIds] });
	}

	wordOccurrences(documentIds: DocumentId[]): Promise<Map<DocumentId, Map<LexemeId, number>>> {
		return this.call({ method: 'wordOccurrences', args: [documentIds] });
	}

	wordLines(documentIds: DocumentId[]): Promise<Map<DocumentId, Map<LexemeId, number>>> {
		return this.call({ method: 'wordLines', args: [documentIds] });
	}

	getMemory(lexemeIds: LexemeId[]): Promise<WordMemory> {
		return this.call({ method: 'getMemory', args: [lexemeIds] });
	}

	tuningAnalysis(): Promise<{ data: TuningDataset; report: TuningReport }> {
		return this.call({ method: 'tuningAnalysis', args: [] });
	}

	parametersInForce(): Promise<{ id: string; set: ParameterSet | null }> {
		return this.call({ method: 'parametersInForce', args: [] });
	}

	parameterHistory(): Promise<
		{ at: string; action: 'apply' | 'rollback'; id: string; set: ParameterSet | null }[]
	> {
		return this.call({ method: 'parameterHistory', args: [] });
	}

	/** Refused (an error) unless the set predicted better against the one in force (FR-012). */
	applyParameters(set: unknown): Promise<void> {
		return this.call<void>({ method: 'applyParameters', args: [set] }).then(earned);
	}

	returnToParameters(id: string | null): Promise<void> {
		return this.call<void>({ method: 'returnToParameters', args: [id] }).then(earned);
	}

	/** What the Taal share is computed from, for moments from `from` on (spec 020). */
	taalInputs(from: string): Promise<TaalInputs> {
		return this.call({ method: 'taalInputs', args: [from] });
	}

	studyOverview(timeZone: string, dayEndHour: number): Promise<StudyOverview> {
		return this.call({ method: 'studyOverview', args: [timeZone, dayEndHour] });
	}

	studySessions(): Promise<StudySession[]> {
		return this.call({ method: 'studySessions', args: [] });
	}

	readHistory(): Promise<HistoryEntry[]> {
		return this.call({ method: 'readHistory', args: [] });
	}

	rebuildProjection(): Promise<void> {
		return this.call({ method: 'rebuildProjection', args: [] });
	}

	exportBody(app: string, createdAt: string): Promise<CopyBody> {
		return this.call({ method: 'exportBody', args: [app, createdAt] });
	}

	exportCopy(app: string, createdAt: string): Promise<{ body: CopyBody; cursor: CopyCursor }> {
		return this.call({ method: 'exportCopy', args: [app, createdAt] });
	}

	exportIncrement(
		app: string,
		createdAt: string,
		cursor: CopyCursor
	): Promise<{ increment: CopyIncrement; cursor: CopyCursor } | null> {
		return this.call({ method: 'exportIncrement', args: [app, createdAt, cursor] });
	}

	startSession(documentId: number, modality: SessionKind): Promise<number> {
		return this.call({ method: 'startSession', args: [documentId, modality] });
	}

	/**
	 * Encounters wait their turn like any read rather than taking READER_CHANGES' single retry slot:
	 * the recorder flushes every few seconds and keeps what failed for its next flush.
	 */
	recordEncounters(sessionId: number, encounters: Encounter[]): Promise<void> {
		return this.call<void>({ method: 'recordEncounters', args: [sessionId, encounters] }).then(
			earned
		);
	}

	hardcoreSession(
		sessionId: number
	): Promise<{ documentId: DocumentId; plan: Record<string, unknown>; steps: StepRecord[] }> {
		return this.call({ method: 'hardcoreSession', args: [sessionId] });
	}

	frequencyRanks(lexemeIds: LexemeId[]): Promise<Map<LexemeId, number>> {
		return this.call({ method: 'frequencyRanks', args: [lexemeIds] });
	}

	/** One step of re-applying each document's corrections: see Repository.reapplyCorrections. */
	reapplyCorrections(
		from: number,
		budgetMs: number
	): Promise<{ rewritten: number; next: DocumentId | null } | null> {
		return this.call({ method: 'reapplyCorrections', args: [from, budgetMs] });
	}

	staleMemory(limit: number): Promise<number[]> {
		return this.call({ method: 'staleMemory', args: [limit] });
	}

	/** Derived data catching up, like replaceTokens: not a reader change. */
	refreshMemory(lexemeIds: number[]): Promise<void> {
		return this.call({ method: 'refreshMemory', args: [lexemeIds] });
	}

	/** A flashcard grade: earned, so it takes READER_CHANGES' path like a mark. */
	recordReview(
		lexemeId: LexemeId,
		grade: number,
		shown?: Occurrence,
		exampleKey?: string,
		help?: CardHelp
	): Promise<void> {
		return this.call<void>({
			method: 'recordReview',
			args: [lexemeId, grade, shown, exampleKey, help]
		}).then(earned);
	}

	importCardExamples(examples: unknown[]): Promise<number> {
		return this.call<number>({ method: 'importCardExamples', args: [examples] }).then(earned);
	}

	cardSentence(lexemeId: LexemeId): Promise<CardSentence | undefined> {
		return this.call({ method: 'cardSentence', args: [lexemeId] });
	}

	cardsToday(cap: number): Promise<CardsToday> {
		return this.call({ method: 'cardsToday', args: [cap] });
	}

	recentEncounters(): Promise<RecentSession[]> {
		return this.call({ method: 'recentEncounters', args: [] });
	}

	importAnki(file: AnkiExport): Promise<AnkiResult> {
		return this.call<AnkiResult>({ method: 'importAnki', args: [file] }).then(earned);
	}

	previewAnki(file: AnkiExport): Promise<AnkiResult> {
		return this.call({ method: 'previewAnki', args: [file] });
	}

	undoAnkiImport(id: string): Promise<number> {
		return this.call<number>({ method: 'undoAnkiImport', args: [id] }).then(earned);
	}

	/**
	 * How the reader says a form divides in one document, or with `parts` null that they take it
	 * back there (spec 004, ADR-0049).
	 */
	correct(language: string, form: string, parts: Part[] | null, occurrence: Occurrence) {
		return this.call<void>({ method: 'correct', args: [language, form, parts, occurrence] }).then(
			earned
		);
	}

	corrections(): Promise<
		{
			language: string;
			form: string;
			parts: string[];
			madeAt: string;
			documentId: DocumentId;
			title: string;
		}[]
	> {
		return this.call({ method: 'corrections', args: [] });
	}

	ankiImports(): Promise<{ id: string; words: number }[]> {
		return this.call({ method: 'ankiImports', args: [] });
	}

	/** Hidden rather than deleted when history points into it; see Repository.removeDocument. */
	removeDocument(id: number): Promise<'deleted' | 'hidden'> {
		return this.call<'deleted' | 'hidden'>({ method: 'removeDocument', args: [id] }).then(earned);
	}

	/** New subtitles for a video: see Repository.replaceDocument. */
	replaceDocument(old: number, replacement: number): Promise<'deleted' | 'hidden'> {
		return this.call<'deleted' | 'hidden'>({
			method: 'replaceDocument',
			args: [old, replacement]
		}).then(earned);
	}

	restoreCopy(
		body: CopyBody
	): Promise<{ restored: Map<number, number> } | { rejected: string; message: string }> {
		return this.call<{ restored: Map<number, number> } | { rejected: string; message: string }>({
			method: 'restoreCopy',
			args: [body]
		}).then(earned);
	}

	readDiagnostics(limit?: number): Promise<Diagnostic[]> {
		return this.call({ method: 'readDiagnostics', args: [limit] });
	}

	clearDiagnostics(): Promise<void> {
		return this.call({ method: 'clearDiagnostics', args: [] });
	}

	recordDiagnostic(kind: DiagnosticKind, detail: string): Promise<void> {
		return this.call({ method: 'recordDiagnostic', args: [kind, detail] });
	}
}

/**
 * Rebuild the error class from its name.
 *
 * `structuredClone` keeps `Error` but flattens the subclass, and the subclass is what ErrorNotice
 * uses to tell a refused input apart from a storage failure (FR-022). Losing it would collapse
 * two different situations into one message.
 */
function rebuild(failure: Failure): Error {
	if (failure.name === 'RejectedInput') return new RejectedInput(failure.message);
	if (failure.name === 'StorageFailure') return new StorageFailure(failure.message);
	const error = new Error(failure.message);
	error.name = failure.name;
	return error;
}
