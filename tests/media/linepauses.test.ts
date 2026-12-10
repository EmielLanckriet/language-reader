import { describe, expect, it } from 'vitest';
import { planPauses, stretchAt, advance } from '../../src/lib/media/linepauses';

/** Seconds a window adds: the integral of (stretch − 1) over the media time it covers. */
function added(windows: ReturnType<typeof planPauses>, from: number, to: number): number {
	let sum = 0;
	for (let t = from; t < to; t += 0.0005) sum += (stretchAt(windows, t) - 1) * 0.0005;
	return sum;
}

describe('longer pauses at line ends', () => {
	// A long line, a short one, one right after with no gap, and one after a scene break.
	const lines = [
		{ start: 1, end: 4 },
		{ start: 4.3, end: 5 },
		{ start: 5, end: 7.5 },
		{ start: 12, end: 14 }
	];

	it('slows the end of a line, never the start of the next, and adds the chosen time', () => {
		const windows = planPauses(lines, 0.6);
		for (const next of [lines[1], lines[2]]) {
			for (let t = next.start - 0.049; t < next.start + 0.15; t += 0.01)
				expect(stretchAt(windows, t) - 1).toBeLessThan(1e-6);
		}
		expect(added(windows, 1, 4.3)).toBeCloseTo(0.6, 2); // room enough before line 2
		expect(added(windows, 4.3, 5)).toBeLessThan(0.6); // a short line takes what fits
		expect(added(windows, 4.3, 5)).toBeGreaterThan(0.1);
		expect(added(windows, 7.5, 12)).toBe(0); // 4.5 s of quiet already: nothing added
		for (let t = 0; t < 14; t += 0.01)
			expect(stretchAt(windows, t)).toBeLessThanOrEqual(2.5 + 1e-9);
		// Playing through the first line end takes 0.6 s longer than at 1×.
		const reached = advance(windows, 1, 3, 1.3 + 0.6);
		expect(reached).toBeCloseTo(4.3, 1);
		expect(planPauses(lines, 0)).toEqual([]);
	});
});
