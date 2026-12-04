/**
 * The messages that cross the worker boundary.
 *
 * Shared by both sides so a change to one is a type error on the other, rather than a runtime
 * surprise that only appears on the phone.
 */

import type { Availability } from './availability';
import type { CardHelp } from '../domain/card-help';
import type { Status } from '../domain/status';

/** Methods the worker will run on the repository, named rather than sent as functions. */
export type Call =
	| { method: 'listDocuments'; args: [] }
	| { method: 'getDocument'; args: [number] }
	| { method: 'saveDocument'; args: [unknown, unknown, unknown] }
	| { method: 'assertState'; args: [number, string, unknown?] }
	| { method: 'getStates'; args: [number[]] }
	| { method: 'setStatus'; args: [number, Status] }
	| { method: 'setStatuses'; args: [{ lexemeId: number; status: Status }[]] }
	| { method: 'cleanupWords'; args: [] }
	| { method: 'getStatuses'; args: [number[]] }
	| { method: 'statusDetail'; args: [number] }
	| { method: 'wordsByForm'; args: [string, string[]] }
	| { method: 'vocabulary'; args: [] }
	| { method: 'wordList'; args: [] }
	| { method: 'wordDetail'; args: [number] }
	| { method: 'getMemory'; args: [number[]] }
	| { method: 'tuningAnalysis'; args: [] }
	| { method: 'parametersInForce'; args: [] }
	| { method: 'parameterHistory'; args: [] }
	| { method: 'applyParameters'; args: [unknown] }
	| { method: 'returnToParameters'; args: [string | null] }
	| { method: 'studyOverview'; args: [string, number] }
	| { method: 'studySessions'; args: [] }
	| { method: 'taalInputs'; args: [string] }
	| { method: 'wordOccurrences'; args: [number[]] }
	| { method: 'wordLines'; args: [number[]] }
	| { method: 'playedThrough'; args: [number[]] }
	| { method: 'lastPlayed'; args: [number[]] }
	| { method: 'deletedWithHistory'; args: [] }
	| { method: 'withdrawDocument'; args: [number, string] }
	| { method: 'readHistory'; args: [] }
	| { method: 'replaceTokens'; args: [number, unknown, unknown] }
	| { method: 'advanceUpgrade'; args: [number, unknown, unknown] }
	| { method: 'staleDocumentIds'; args: [string, string] }
	| { method: 'rebuildProjection'; args: [] }
	| { method: 'exportBody'; args: [string, string] }
	| { method: 'exportCopy'; args: [string, string] }
	| { method: 'exportIncrement'; args: [string, string, unknown] }
	| { method: 'restoreCopy'; args: [unknown] }
	| { method: 'removeDocument'; args: [number] }
	| { method: 'replaceDocument'; args: [number, number] }
	| { method: 'startSession'; args: [number, string] }
	| { method: 'recordEncounters'; args: [number, unknown[]] }
	| { method: 'hardcoreSession'; args: [number] }
	| { method: 'frequencyRanks'; args: [number[]] }
	| { method: 'recentEncounters'; args: [] }
	| { method: 'recordReview'; args: [number, number, unknown, string?, CardHelp?] }
	| { method: 'importCardExamples'; args: [unknown[]] }
	| { method: 'cardSentence'; args: [number] }
	| { method: 'cardsToday'; args: [number] }
	| { method: 'staleMemory'; args: [number] }
	| { method: 'reapplyCorrections'; args: [number, number] }
	| { method: 'refreshMemory'; args: [number[]] }
	| { method: 'importAnki'; args: [unknown] }
	| { method: 'previewAnki'; args: [unknown] }
	| { method: 'undoAnkiImport'; args: [string] }
	| { method: 'ankiImports'; args: [] }
	| { method: 'correct'; args: [string, string, unknown, unknown] }
	| { method: 'corrections'; args: [] }
	| { method: 'readDiagnostics'; args: [number?] }
	| { method: 'clearDiagnostics'; args: [] }
	| { method: 'recordDiagnostic'; args: [string, string] };

export type Request = { id: number } & Call;

/**
 * Messages that are not calls: things the page knows and the worker cannot see for itself.
 *
 * Visibility is the important one. The worker holds the storage lease only while the page is the
 * one being looked at, and `document.visibilityState` is `[Exposed=Window]` — so the page has to
 * tell it.
 */
export type Control =
	| { kind: 'visibility'; visible: boolean }
	| { kind: 'retry' }
	// The native build (ADR-0047): the page's answers about the database file, which only it can
	// reach, because Tauri's invoke is not exposed to workers.
	| { kind: 'native-loaded'; bytes: ArrayBuffer }
	| { kind: 'native-failed'; message: string };

export type ToWorker = Request | Control;

/**
 * Errors are flattened to a name and a message.
 *
 * `structuredClone` preserves `Error` but not its subclass, and the interface needs the subclass:
 * FR-022 says a refused input and a storage failure must read differently. The name is carried
 * across explicitly and the class rebuilt on the other side.
 */
export interface Failure {
	name: string;
	message: string;
}

export type Response =
	/**
	 * Pushed whenever it changes, never asked for. The interface has to be able to say "this window
	 * cannot save" the moment it becomes true, and a screen that had to poll for it would show a
	 * stale answer for exactly as long as it mattered.
	 */
	| { kind: 'availability'; state: Availability }
	| { kind: 'result'; id: number; value: unknown }
	| { kind: 'failure'; id: number; error: Failure }
	| { kind: 'native-load' }
	| { kind: 'native-commit'; batch: ArrayBuffer };
