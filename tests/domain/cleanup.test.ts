import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { explain, type Entry } from '../../src/lib/analyzer/gloss';
import {
	COMMON_WORDS,
	isRare,
	propose,
	rarestFirst,
	UNSTABLE_DAYS,
	type CleanupWord
} from '../../src/lib/domain/cleanup';

// Clean up cards (#59), on words from the 2026-11-12 hand cleanup (docs/backlog.md).

const entry = (meaning: string): Entry[] => [{ pinyin: 'x', meaning }];
// CC-CEDICT has 四十 as a number and 万一 as a word (2026-12-04, static/dictionary-zh.txt).
const dictionary = new Map<string, Entry[]>([
	['四十', entry('forty; 40')],
	['万一', entry('just in case; if by any chance; contingency')],
	...'和 数 和数 影响 到 有 一次 候 四 十 三 千 多 看清 看清楚 楚 熊 大'
		.split(' ')
		.map((w): [string, Entry[]] => [w, entry(w)])
]);
const word = (form: string, stability: number, rank?: number): CleanupWord => ({
	lexemeId: 1,
	form,
	stability,
	...(rank === undefined ? {} : { rank })
});
const proposal = (w: CleanupWord) => propose(w, explain(dictionary, w.form));

describe('proposing a rare active word', () => {
	it('ignores glued words, names and numbers, however stable', () => {
		for (const form of ['影响到', '熊大', '四十', '三千多', 'OK'])
			expect(proposal(word(form, 30))).toBe('ignore');
	});

	it('keeps a numeral word the dictionary means otherwise', () => {
		expect(proposal(word('万一', 30))).toBe('judge');
	});

	it('retires a dictionary word up to 14 days stable, and leaves the rest to the reader', () => {
		expect(proposal(word('候', UNSTABLE_DAYS))).toBe('retire');
		expect(proposal(word('候', UNSTABLE_DAYS + 0.1))).toBe('judge');
		// A fragment that is a dictionary word passes every check: the reader judges it.
		expect(proposal(word('楚', 25))).toBe('judge');
	});

	it('never proposes ignoring a word the dictionary has whole that is no number', () => {
		fc.assert(
			fc.property(
				fc.constantFrom('候', '看清楚', '一次', '影响', '和数', '万一'),
				fc.double({ min: 0, max: 400, noNaN: true }),
				(form, stability) => {
					expect(proposal(word(form, stability))).not.toBe('ignore');
				}
			)
		);
	});
});

describe('which words are rare', () => {
	it('is everything outside the most common, unlisted words included', () => {
		expect(isRare(word('的', 1, 0))).toBe(false);
		expect(isRare(word('x', 1, COMMON_WORDS - 1))).toBe(false);
		expect(isRare(word('x', 1, COMMON_WORDS))).toBe(true);
		expect(isRare(word('x', 1))).toBe(true);
	});

	it('orders unlisted words first, then by falling frequency', () => {
		const words = [word('a', 1, 5000), word('b', 1), word('c', 1, 9000)];
		expect(words.sort(rarestFirst).map((w) => w.form)).toEqual(['b', 'c', 'a']);
	});
});
