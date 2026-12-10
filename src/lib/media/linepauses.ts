/**
 * Longer pauses at line ends (#68): the end of each line slows down and is back to the chosen
 * speed before the next line starts. Speakers lengthen a phrase's last syllable; this does more of
 * the same, so there is a moment more to take in a line before the next one comes.
 *
 * Why this shape (offline tests, scripts/measure/stretch/, 2026-12-10):
 * - stretching only pauses missed the line ends that need it: in dialogue two in three have no
 *   pause at all (render_boundary.py);
 * - a short window centred on the line end reached into the next line's first sound and smeared
 *   it ("the slowdown affects the beginning of speaking", 10/100);
 * - so the window ends GUARD_S before the next line, and the stretch is capped at MAX_STRETCH,
 *   where Signalsmith's even slowing still rated well; a short line takes only what fits.
 * Line starts sit on the voice (official tracks: median +0.01 s), so they are the guard.
 * The slowing is deepest mid-window, not just before the guard as in the offline test: in the app
 * the pitch correction follows the speed with the phone's timer jitter, and a steep return to
 * speed made a steady tone wobble up to 4–7 semitones (p95 200–340 cents); even, 2–3 (130–156).
 */

export const PAUSE_STEPS = [0, 0.3, 0.6, 1];

const GUARD_S = 0.05;
const WINDOW_S = 0.7;
const MAX_STRETCH = 2.5;
/** A line's first moment is never slowed, whatever the line before it needs. */
const LINE_START_S = 0.15;
/** Lines this far apart already have their pause. */
const QUIET_S = 1.5;
/** The mean of the window's curve, sin²(π·u), over u in 0..1. */
const SHAPE = 0.5;

/** Media time [start, end) slowed by 1 + k·sin²(π·u), u running 0 → 1 across it. */
export interface PauseWindow {
	start: number;
	end: number;
	k: number;
}

type Timed = { start: number; end: number };

/** The windows for `addS` more seconds at each line end; none for 0. */
export function planPauses(lines: readonly Timed[], addS: number): PauseWindow[] {
	if (addS <= 0) return [];
	const windows: PauseWindow[] = [];
	let previousEnd = -Infinity;
	for (let i = 0; i + 1 < lines.length; i++) {
		const line = lines[i],
			next = lines[i + 1];
		if (next.start - line.end >= QUIET_S) continue;
		const end = next.start - GUARD_S;
		const fitsAll = addS / ((MAX_STRETCH - 1) * SHAPE);
		const start = Math.max(
			end - Math.max(WINDOW_S, fitsAll),
			line.start + LINE_START_S,
			previousEnd
		);
		const length = end - start;
		if (length < 0.1) continue;
		const add = Math.min(addS, (MAX_STRETCH - 1) * SHAPE * length);
		windows.push({ start, end, k: add / (length * SHAPE) });
		previousEnd = end;
	}
	return windows;
}

/** How many times slower than the chosen speed media time `t` plays: 1 outside the windows. */
export function stretchAt(windows: readonly PauseWindow[], t: number): number {
	let lo = 0,
		hi = windows.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1,
			w = windows[mid];
		if (t < w.start) hi = mid - 1;
		else if (t >= w.end) lo = mid + 1;
		else return 1 + w.k * Math.sin((Math.PI * (t - w.start)) / (w.end - w.start)) ** 2;
	}
	return 1;
}

/** Where media time `from` gets to after `wallS` seconds of playing at `rate` with the windows. */
export function advance(
	windows: readonly PauseWindow[],
	rate: number,
	from: number,
	wallS: number
): number {
	const step = 0.005;
	let t = from;
	for (let left = wallS; left > 1e-9; left -= step)
		t += (rate * Math.min(step, left)) / stretchAt(windows, t);
	return t;
}
