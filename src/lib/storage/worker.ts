/**
 * The worker that owns the database.
 *
 * SQLite has to live here rather than on the main thread, and the reason is narrow but absolute:
 * persisting to OPFS needs `FileSystemFileHandle.createSyncAccessHandle()`, and that method is
 * `[Exposed=DedicatedWorker]`. On the main thread it simply does not exist.
 *
 * Because the whole repository runs in here, it stays *synchronous* — the same code the tests
 * exercise directly against an in-memory database. Only the boundary is asynchronous.
 *
 * What is new in slice 1 is that the database is not simply opened once and kept. The storage lease
 * is exclusive per origin, so this worker takes it while the page is the one being looked at and
 * gives it back when the page is hidden. Which state that leaves things in is decided by
 * availability.ts, which is pure and tested; performed by lease.ts, which is not; and coordinated
 * here.
 */

import type { AnkiExport } from '../domain/anki';
import { type Database } from './db';
import { Repository, type UpgradeBatch } from './repository';
import { CopyRejected, type CopyBody, type CopyCursor } from '../backup/format';
import { acquire, release } from './lease';
import { fromPage } from './native-file';
import { next, acceptsWrites, type Availability, type Event } from './availability';
import type { Encounter, SessionKind } from '../domain/encounter';
import { clearDiagnostics, readDiagnostics, recordDiagnostic } from '../diagnostics/log';
import type { DiagnosticKind } from '../diagnostics/log';
import type { IngestedDocument } from '../content/types';
import type { AnalyzerStamp, ResolvedToken } from '../analyzer/resolve';
import type { Occurrence } from '../domain/types';
import type { Part } from '../domain/corrections';
import type { Request, Response, ToWorker } from './protocol';
import frequencyUrl from '../domain/frequency-zh.txt?url';

/**
 * The two calls that create data the reader earned, and the only ones that go through FR-015's
 * "try again, then carry out what they were doing" path. Everything else waits its turn instead.
 */
// Deliberately NOT including 'replaceTokens' or 'advanceUpgrade'. Re-derivation is the application catching up with
// itself, not the reader making a change: there is nothing to remember and retry on their behalf,
// and raising the read-only notice for background work would tell them something is wrong when
// nothing is. Without the lease it simply fails, the sweep moves on, and the document stays stale
// until a copy that can write picks it up (FR-019, FR-027).
const READER_CHANGES = new Set([
	'saveDocument',
	'assertState',
	'setStatus',
	'setStatuses',
	'removeDocument',
	'replaceDocument',
	'importAnki',
	'importCardExamples',
	'undoAnkiImport',
	'recordReview',
	'correct'
]);

let state: Availability = { kind: 'paused' };
let db: Database | undefined;
let repository: Repository | undefined;

/** A change the reader made while this copy could not save, waiting on one attempt to take. */
let remembered: Request | undefined;

/**
 * General word frequency, most frequent first (issue #5), which new cards are picked by. Fetched
 * once when the worker starts (precached, so offline too) and given to every repository opened.
 * Without it new cards keep their id order, which is worth a diagnostic, not a refusal.
 */
let frequency: string[] | undefined;
void fetch(frequencyUrl)
	.then((response) => {
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		return response.text();
	})
	.then((text) => {
		frequency = text.split('\n').filter((line) => line !== '' && !line.startsWith('#'));
		repository?.setFrequency(frequency);
	})
	.catch((error) => {
		if (db)
			recordDiagnostic(db, 'storage', `Could not load the word frequency list: ${String(error)}`);
	});

/** Calls that arrived before the lease did. Resolved when it arrives, rejected if it will not. */
let waiting: { run: () => void; giveUp: (cause: string) => void }[] = [];

// A page that is running is a page someone is looking at, until it says otherwise.
apply({ kind: 'became-visible' });

self.onmessage = (event: MessageEvent<ToWorker>) => {
	const message = event.data;

	if ('kind' in message) {
		if (message.kind === 'native-loaded' || message.kind === 'native-failed') {
			fromPage(message);
		} else if (message.kind === 'visibility') {
			apply({ kind: message.visible ? 'became-visible' : 'became-hidden' });
		} else {
			apply({ kind: 'reader-asked-to-retry' });
		}
		return;
	}

	handle(message);
};

function handle(request: Request): void {
	// A change the reader made. If this copy cannot save, the attempt to fix that happens *inside*
	// the action: it is either performed or refused, never held in hope (FR-012, FR-015).
	if (READER_CHANGES.has(request.method)) {
		if (acceptsWrites(state)) return respond(request);

		if (remembered) return fail(request, 'Another change is already waiting on storage.');
		remembered = request;
		apply({ kind: 'reader-attempted-change' });
		return;
	}

	// Everything else waits rather than being refused. This matters more than it looks: tying the
	// lease to visibility means every return to the foreground passes through `acquiring`, so a
	// read that resolved empty during it would show the reader an empty library every time they came
	// back — indistinguishable from having lost everything.
	if (state.kind === 'holding') return respond(request);
	if (state.kind === 'refused') return fail(request, describeRefusal(state));

	waiting.push({
		run: () => respond(request),
		giveUp: (cause) => fail(request, cause)
	});
}

function apply(event: Event): void {
	const step = next(state, event);
	const changed = step.state !== state;
	state = step.state;

	if (changed) announce();

	switch (step.effect) {
		case 'acquire':
			void take();
			break;
		case 'release':
			void give();
			break;
		case 'perform-remembered-change': {
			const request = remembered;
			remembered = undefined;
			drain();
			if (request) respond(request);
			break;
		}
		case 'none':
			if (state.kind === 'holding') drain();
			else if (state.kind === 'refused') abandon(describeRefusal(state));
			break;
	}
}

async function take(): Promise<void> {
	const result = await acquire();
	if (result.ok) {
		db = result.db;
		repository = new Repository(db);
		if (frequency) repository.setFrequency(frequency);
		repository.ensureMemory();
		apply({ kind: 'acquire-succeeded' });
	} else {
		apply({ kind: 'acquire-failed', cause: result.cause });
	}
}

async function give(): Promise<void> {
	const closing = db;
	db = undefined;
	repository = undefined;
	await release(closing);
}

/** Let through everything that was waiting for the lease. */
function drain(): void {
	const queued = waiting;
	waiting = [];
	for (const item of queued) item.run();
}

/** Tell everything that was waiting that it is not going to happen. */
function abandon(cause: string): void {
	const queued = waiting;
	waiting = [];
	for (const item of queued) item.giveUp(cause);

	const request = remembered;
	remembered = undefined;
	if (request) fail(request, cause);
}

function describeRefusal(refused: Availability): string {
	if (refused.kind !== 'refused') return 'Storage is not available.';
	return refused.cause.kind === 'another-copy'
		? 'Another window has your library open, so this one cannot save.'
		: 'This device will not let the app store anything right now.';
}

function announce(): void {
	self.postMessage({ kind: 'availability', state } satisfies Response);
}

function respond(request: Request): void {
	try {
		self.postMessage({ kind: 'result', id: request.id, value: run(request) } satisfies Response);
	} catch (error) {
		const failure =
			error instanceof Error
				? { name: error.name, message: error.message }
				: { name: 'Error', message: String(error) };
		self.postMessage({ kind: 'failure', id: request.id, error: failure } satisfies Response);
	}
}

function fail(request: Request, message: string): void {
	self.postMessage({
		kind: 'failure',
		id: request.id,
		error: { name: 'StorageFailure', message }
	} satisfies Response);
}

/**
 * Dispatch one call.
 *
 * Written as an explicit switch rather than `repository[method](...args)`. The latter is shorter
 * and would let any message name a method — including one that was never meant to be reachable
 * from outside. This way the reachable surface is the list you can read.
 */
function run(request: Request): unknown {
	if (!repository || !db) throw new Error('The database is not open.');

	switch (request.method) {
		case 'listDocuments':
			return repository.listDocuments();
		case 'getDocument':
			return repository.getDocument(request.args[0]);
		case 'saveDocument':
			return repository.saveDocument(
				request.args[0] as IngestedDocument,
				request.args[1] as ResolvedToken[],
				request.args[2] as AnalyzerStamp
			);
		case 'assertState':
			return repository.assertState(
				request.args[0],
				request.args[1],
				request.args[2] as Occurrence | undefined
			);
		case 'getMemory':
			return repository.getMemory(request.args[0]);
		case 'tuningAnalysis':
			return repository.tuningAnalysis();
		case 'parametersInForce':
			return repository.parametersInForce();
		case 'parameterHistory':
			return repository.parameterHistory();
		case 'applyParameters':
			return repository.applyParameters(request.args[0]);
		case 'returnToParameters':
			return repository.returnToParameters(request.args[0]);
		case 'studySessions':
			return repository.studySessions();
		case 'studyOverview':
			return repository.studyOverview(request.args[0], undefined, request.args[1]);
		case 'taalInputs':
			return repository.taalInputs(request.args[0]);
		case 'wordOccurrences':
			return repository.wordOccurrences(request.args[0]);
		case 'wordLines':
			return repository.wordLines(request.args[0]);
		case 'playedThrough':
			return repository.playedThrough(request.args[0]);
		case 'lastPlayed':
			return repository.lastPlayed(request.args[0]);
		case 'deletedWithHistory':
			return repository.deletedWithHistory();
		case 'withdrawDocument':
			return repository.withdrawDocument(request.args[0], request.args[1]);
		case 'getStates':
			return repository.getStates(request.args[0]);
		case 'setStatus':
			return repository.setStatus(request.args[0], request.args[1]);
		case 'setStatuses':
			return repository.setStatuses(request.args[0]);
		case 'cleanupWords':
			return repository.cleanupWords();
		case 'getStatuses':
			return repository.getStatuses(request.args[0]);
		case 'statusDetail':
			return repository.statusDetail(request.args[0]);
		case 'wordsByForm':
			return repository.wordsByForm(request.args[0], request.args[1]);
		case 'vocabulary':
			return repository.vocabulary();
		case 'wordList':
			return repository.wordList();
		case 'wordDetail':
			return repository.wordDetail(request.args[0]);
		case 'readHistory':
			return repository.readHistory();
		case 'replaceTokens':
			return repository.replaceTokens(
				request.args[0],
				request.args[1] as ResolvedToken[],
				request.args[2] as AnalyzerStamp
			);
		case 'advanceUpgrade':
			return repository.advanceUpgrade(
				request.args[0],
				request.args[1] as UpgradeBatch,
				request.args[2] as AnalyzerStamp
			);
		case 'staleDocumentIds':
			return repository.staleDocumentIds(request.args[0], request.args[1]);
		case 'rebuildProjection':
			return repository.rebuildProjection();
		case 'removeDocument':
			return repository.removeDocument(request.args[0]);
		case 'replaceDocument':
			return repository.replaceDocument(request.args[0], request.args[1]);
		case 'startSession':
			return repository.startSession(request.args[0], request.args[1] as SessionKind);
		case 'hardcoreSession':
			return repository.hardcoreSession(request.args[0]);
		case 'frequencyRanks':
			return repository.frequencyRanks(request.args[0]);
		case 'recordEncounters':
			return repository.recordEncounters(request.args[0], request.args[1] as Encounter[]);
		case 'staleMemory':
			return repository.staleMemory(request.args[0]);
		case 'reapplyCorrections':
			return repository.reapplyCorrections(request.args[0], request.args[1]);
		case 'refreshMemory':
			return repository.refreshMemory(request.args[0]);
		case 'recordReview':
			return repository.recordReview(
				request.args[0],
				request.args[1],
				request.args[2] as Occurrence,
				undefined,
				request.args[3],
				request.args[4]
			);
		case 'importCardExamples':
			return repository.importCardExamples(request.args[0]);
		case 'cardSentence':
			return repository.cardSentence(request.args[0]);
		case 'cardsToday':
			return repository.cardsToday(request.args[0]);
		case 'recentEncounters':
			return repository.recentEncounters();
		case 'importAnki':
			return repository.importAnki(request.args[0] as AnkiExport);
		case 'previewAnki':
			return repository.previewAnki(request.args[0] as AnkiExport);
		case 'undoAnkiImport':
			return repository.undoAnkiImport(request.args[0]);
		case 'ankiImports':
			return repository.ankiImports();
		case 'correct':
			return repository.correct(
				request.args[0],
				request.args[1],
				request.args[2] as Part[] | null,
				request.args[3] as Occurrence
			);
		case 'corrections':
			return repository.corrections();
		case 'exportBody':
			return repository.exportBody(request.args[0], request.args[1]);
		case 'exportCopy':
			return repository.exportCopy(request.args[0], request.args[1]);
		case 'exportIncrement':
			return repository.exportIncrement(
				request.args[0],
				request.args[1],
				request.args[2] as CopyCursor
			);
		case 'restoreCopy':
			// A refusal is an answer, not a failure: it crosses the boundary as a value, so the page
			// can say which check refused (a thrown error arrives here without its fields).
			try {
				return { restored: repository.restoreCopy(request.args[0] as CopyBody) };
			} catch (error) {
				if (error instanceof CopyRejected) return { rejected: error.check, message: error.message };
				throw error;
			}
		case 'readDiagnostics':
			return readDiagnostics(db, request.args[0]);
		case 'clearDiagnostics':
			return clearDiagnostics(db);
		case 'recordDiagnostic':
			return recordDiagnostic(db, request.args[0] as DiagnosticKind, request.args[1]);
	}
}
