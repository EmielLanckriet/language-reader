// How hard each video is, from the video alone, beside what it cost the reader on lines studied for
// the first time. Read-only.
//
//   node scripts/analysis-29/video-difficulty.mjs PHONE.db ROWS_DIR
//
// Needs ROWS_DIR/studied-lines.json (studied-lines.mjs); writes ROWS_DIR/video-difficulty.json.
// Density: Han characters per minute of video, the slope of where playback was in the text against
// media time (ticks at speed 1), so pauses count. Rare: word tokens ranked > 5,000 by wordfreq or
// unlisted. Costs: on lines studied for the first time, lookups per 100 Han characters (vocabulary)
// and, on those without a lookup at normal speed, replays per 10 Han characters (the ear).

import { readFile, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const [dbPath, dir] = process.argv.slice(2);
if (!dir) throw new Error('Usage: video-difficulty.mjs DB ROWS_DIR');
const root = fileURLToPath(new URL('../../', import.meta.url));
const db = new DatabaseSync(dbPath, { readOnly: true });
const lines = JSON.parse(await readFile(`${dir}/studied-lines.json`, 'utf8'));
const rank = new Map();
(await readFile(root + 'src/lib/domain/frequency-zh.txt', 'utf8'))
	.split('\n')
	.filter((l) => l && !l.startsWith('#'))
	.forEach((w, i) => rank.has(w) || rank.set(w, i + 1));
const HAN = /\p{Script=Han}/gu;

const out = [];
for (const doc of new Set(lines.map((r) => r.doc))) {
	const { raw_content: raw, title } = db
		.prepare('SELECT raw_content, title FROM document WHERE id = ?')
		.get(doc);
	const cps = [...raw];
	// Han characters before each code point.
	const before = new Array(cps.length + 1).fill(0);
	for (let i = 0; i < cps.length; i++)
		before[i + 1] = before[i] + (/\p{Script=Han}/u.test(cps[i]) ? 1 : 0);
	const ticks = db
		.prepare(
			`SELECT media_ms ms, from_offset f FROM encounter WHERE kind='played' AND document_id=? AND speed=1 ORDER BY media_ms`
		)
		.all(doc);
	// Least squares of Han position on minutes; the median over ticks at each position keeps replays out.
	const xs = ticks.map((t) => t.ms / 60000),
		ys = ticks.map((t) => before[Math.min(t.f, cps.length)]);
	const n = xs.length,
		mx = xs.reduce((a, b) => a + b, 0) / n,
		my = ys.reduce((a, b) => a + b, 0) / n;
	let sxy = 0,
		sxx = 0,
		syy = 0;
	for (let i = 0; i < n; i++) {
		sxy += (xs[i] - mx) * (ys[i] - my);
		sxx += (xs[i] - mx) ** 2;
		syy += (ys[i] - my) ** 2;
	}
	const density = sxy / sxx;
	const fitR2 = sxy ** 2 / (sxx * syy);
	const words = db
		.prepare(
			'SELECT l.surface s FROM token t JOIN lexeme l ON l.id = t.lexeme_id WHERE t.document_id = ? AND t.is_word = 1'
		)
		.all(doc)
		.filter((w) => /\p{Script=Han}/u.test(w.s));
	// Line starts: a replay is followed by a tick that starts exactly at its line (checked against
	// Boonie Bears' cues: median 1 ms). Speaking speed: Han characters over the time to the next
	// line's start, for consecutive lines both started this way, gaps of 0.3–8 s.
	const ev = db
		.prepare(
			`SELECT kind, media_ms, detail FROM encounter WHERE kind IN ('replay','played')
			AND session_id IN (SELECT id FROM session WHERE document_id = ?) ORDER BY device_id, device_seq`
		)
		.all(doc);
	const startsOf = new Map();
	for (let i = 0; i + 1 < ev.length; i++) {
		if (ev[i].kind !== 'replay' || ev[i + 1].kind !== 'played') continue;
		const d = JSON.parse(ev[i].detail);
		const L = d.toPrevious ? d.line - 1 : d.line;
		if (!startsOf.has(L)) startsOf.set(L, []);
		startsOf.get(L).push(ev[i + 1].media_ms);
	}
	const start = new Map([...startsOf].map(([L, a]) => [L, a.sort((x, y) => x - y)[a.length >> 1]]));
	const rawLines = raw.split('\n');
	const spoken = (l) => l.replace(/^[^：:]{1,6}[：:]/, '').match(HAN)?.length ?? 0;
	let sh = 0,
		st = 0,
		timed = 0;
	for (const [L, t] of start) {
		const next = start.get(L + 1);
		if (next === undefined) continue;
		const gap = (next - t) / 1000;
		if (gap < 0.3 || gap > 8 || !spoken(rawLines[L])) continue;
		sh += spoken(rawLines[L]);
		st += gap;
		timed++;
	}
	const rare = words.filter((w) => (rank.get(w.s) ?? 50001) > 5000).length / words.length;
	const textLines = raw
		.split('\n')
		.map((l) => l.match(HAN)?.length ?? 0)
		.filter((x) => x > 0);
	const fresh = lines.filter((r) => r.doc === doc && r.before_studied === 0);
	const ear = fresh.filter((r) => r.lookups === 0 && r.minSpeed >= 1);
	const han = (rs) => rs.reduce((s, r) => s + r.han, 0);
	out.push({
		doc,
		title: title.slice(0, 50),
		first_studied: lines
			.filter((r) => r.doc === doc)
			.map((r) => r.at)
			.sort()[0],
		density_han_per_min: density,
		speed_han_per_s: timed >= 20 ? sh / st : null,
		speed_lines: timed,
		density_fit_r2: fitR2,
		rare_share: rare,
		mean_line_han: textLines.reduce((a, b) => a + b, 0) / textLines.length,
		fresh_lines: fresh.length,
		lookups_per_100_han: fresh.length
			? (100 * fresh.reduce((s, r) => s + r.lookups, 0)) / han(fresh)
			: null,
		ear_lines: ear.length,
		replays_per_10_han: ear.length
			? (10 * ear.reduce((s, r) => s + r.replays, 0)) / han(ear)
			: null,
		prior_listen: ear.length ? ear.reduce((s, r) => s + r.before_listen, 0) / ear.length : null,
		prior_other: ear.length ? ear.reduce((s, r) => s + r.before_other, 0) / ear.length : null,
		replays_per_line: ear.length ? ear.reduce((s, r) => s + r.replays, 0) / ear.length : null
	});
}
out.sort((a, b) => (a.first_studied < b.first_studied ? -1 : 1));
await writeFile(`${dir}/video-difficulty.json`, JSON.stringify(out, null, 1));
const f = (x, d = 2) => (x === null ? '–' : x.toFixed(d));
console.log(
	'doc first      han/s (lines)  rare%  line  | lines  look/100  ear-lines  rep/10han  rep/line  prior L/O  title'
);
for (const v of out)
	console.log(
		String(v.doc).padStart(3),
		v.first_studied.slice(0, 10),
		f(v.speed_han_per_s).padStart(5),
		`(${String(v.speed_lines).padStart(3)})`,
		f(100 * v.rare_share, 1).padStart(5),
		f(v.mean_line_han, 1).padStart(5),
		'|',
		String(v.fresh_lines).padStart(5),
		f(v.lookups_per_100_han).padStart(8),
		String(v.ear_lines).padStart(9),
		f(v.replays_per_10_han).padStart(9),
		f(v.replays_per_line).padStart(8),
		`${f(v.prior_listen, 1)}/${f(v.prior_other, 1)}`.padStart(9),
		' ' + v.title.slice(0, 26)
	);
