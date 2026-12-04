/**
 * Cleaning up the cards (#59): active words outside the most common Chinese words, each proposed
 * for retiring, ignoring, or the reader's own judgement. The rules of the 2026-11-12 hand cleanup
 * (docs/backlog.md): a rare word not yet stable is retired, so it leaves the cards but stays
 * remembered; a word that is not one (glued by segmentation or subtitles, a name, a number) is
 * ignored. Fragments that happen to be words (楚 from 看清楚) pass every check: the reader judges
 * those.
 */
import { numberOf, type Part } from '../analyzer/gloss';
import type { LexemeId } from './types';

/** Words ranked below this in general frequency are common: never proposed. */
export const COMMON_WORDS = 4000;
/** Reading stability, in days, up to which a rare word is retired. */
export const UNSTABLE_DAYS = 14;

export interface CleanupWord {
	lexemeId: LexemeId;
	form: string;
	/** Reading stability in days. */
	stability: number;
	/** Position in general Chinese frequency, 0 the most frequent; absent for an unlisted word. */
	rank?: number;
}

export type Proposal = 'retire' | 'ignore' | 'judge';

export const isRare = (word: CleanupWord) => !(word.rank !== undefined && word.rank < COMMON_WORDS);

/** Whether CC-CEDICT has the word itself: explain() gave it back whole, not as its pieces. */
export const isEntry = (form: string, parts: readonly Part[]) =>
	parts.length === 1 && parts[0].text === form;

/**
 * What to propose for a rare active word, given what explain() made of it. A number counts as no
 * word unless the dictionary means something else by it: 四十 is "forty; 40", 万一 "just in case".
 */
export function propose(word: CleanupWord, parts: readonly Part[]): Proposal {
	const entry = isEntry(word.form, parts);
	const number =
		numberOf(word.form) !== undefined &&
		(!entry || parts[0].entries.some((each) => /\d/.test(each.meaning)));
	if (!entry || number || !/^\p{Script=Han}+$/u.test(word.form)) return 'ignore';
	return word.stability <= UNSTABLE_DAYS ? 'retire' : 'judge';
}

/** Rarest first: unlisted words, then by falling frequency. */
export const rarestFirst = (a: CleanupWord, b: CleanupWord) =>
	(b.rank ?? Infinity) - (a.rank ?? Infinity) || a.form.localeCompare(b.form, 'zh');
