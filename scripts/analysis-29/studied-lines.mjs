// Hearings per line in sessions answered "Studied it" (attention "all"), where the reader replays a
// line until every word is heard clearly: one row per line per such session, with what the line
// had been through before. Read-only.
//
//   node scripts/analysis-29/studied-lines.mjs PHONE.db ROWS_DIR
//
// ROWS_DIR holds build-rows.mjs's sessions.json (session kinds); writes ROWS_DIR/studied-lines.json.

import { readFile, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

const [dbPath, dir] = process.argv.slice(2);
if (!dir) throw new Error('Usage: studied-lines.mjs DB ROWS_DIR');
const db = new DatabaseSync(dbPath, { readOnly: true });
const sessions = JSON.parse(await readFile(`${dir}/sessions.json`, 'utf8'));
const kindOf = new Map(sessions.map((s) => [s.session, s]));
const sessionRow = new Map(
	db
		.prepare('SELECT id, device_seq FROM session')
		.all()
		.map((r) => [r.id, r.device_seq])
);
const kind = (sessionId) => kindOf.get(sessionRow.get(sessionId))?.kind ?? 'unknown';

// Lines of each document, in code points, as offsets are.
const lines = new Map();
const speech = new Map();
for (const d of db.prepare('SELECT id, raw_content, title FROM document').all()) {
	const cps = [...d.raw_content];
	const ranges = [];
	let start = 0;
	for (let i = 0; i <= cps.length; i++)
		if (i === cps.length || cps[i] === '\n') {
			ranges.push({ start, end: i, text: cps.slice(start, i).join('') });
			start = i + 1;
		}
	lines.set(d.id, { ranges, title: d.title });
}
const lineAt = (doc, offset) => {
	const r = lines.get(doc)?.ranges;
	if (!r) return -1;
	let lo = 0,
		hi = r.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (r[mid].start <= offset) lo = mid;
		else hi = mid - 1;
	}
	return lo;
};
// Video length from the furthest playback: speech rate = Han characters per minute of video.
for (const r of db
	.prepare(
		`SELECT document_id d, MAX(json_extract(detail,'$.toMs')) ms FROM encounter WHERE kind='played' GROUP BY 1`
	)
	.all()) {
	const han = (lines.get(r.d)?.ranges ?? []).reduce(
		(s, l) => s + (l.text.match(/\p{Script=Han}/gu)?.length ?? 0),
		0
	);
	speech.set(r.d, { minutes: r.ms / 60000, charsPerMin: han / (r.ms / 60000) });
}

const events = db
	.prepare(
		`SELECT kind, session_id, document_id, from_offset, to_offset, media_ms, speed, text_visible, detail, at
		FROM encounter WHERE kind IN ('played','replay','lookup') AND session_id IS NOT NULL ORDER BY device_id, device_seq`
	)
	.all();

// Copies of one text (a re-import) share their lines' history: keyed by the first copy's id.
const canonical = new Map();
{
	const byText = new Map();
	for (const d of db.prepare('SELECT id, raw_content FROM document ORDER BY id').all()) {
		if (!byText.has(d.raw_content)) byText.set(d.raw_content, d.id);
		canonical.set(d.id, byText.get(d.raw_content));
	}
}
// The document of each session (replays carry none).
const docOf = new Map(
	db
		.prepare('SELECT id, document_id FROM session')
		.all()
		.map((r) => [r.id, r.document_id])
);

// Per line: earlier sessions that played it, by kind. Per studied session and line: hearings.
const history = new Map(); // `${doc}/${line}` -> { sessions: Map(session -> kind) }
const rows = new Map(); // `${session}/${line}` -> row
let check = { replays: 0, agreed: 0 };
let pendingReplay = null;
const touch = (doc, line, session, at, speed) => {
	const key = `${canonical.get(doc)}/${line}`;
	if (!history.has(key)) history.set(key, new Map());
	const seen = history.get(key);
	if (!seen.has(session)) seen.set(session, { kind: kind(session), at });
	if (kind(session) !== 'attentive') return null;
	const rk = `${session}/${line}`;
	if (!rows.has(rk)) {
		const before = [...seen].filter(([s]) => s !== session).map(([, v]) => v.kind);
		const l = lines.get(doc).ranges[line];
		rows.set(rk, {
			session,
			doc,
			title: lines.get(doc).title.slice(0, 40),
			line,
			text: l.text,
			han: l.text.match(/\p{Script=Han}/gu)?.length ?? 0,
			at,
			replays: 0,
			lookups: 0,
			minSpeed: speed ?? 1,
			before_total: before.length,
			before_studied: before.filter((k) => k === 'attentive').length,
			before_listen: before.filter((k) => k === 'listen-only').length,
			before_other: before.filter((k) => k !== 'attentive' && k !== 'listen-only').length,
			chars_per_min: speech.get(doc)?.charsPerMin ?? null
		});
	}
	const row = rows.get(rk);
	if (speed) row.minSpeed = Math.min(row.minSpeed, speed);
	return row;
};
for (const e of events) {
	const doc = e.document_id ?? docOf.get(e.session_id);
	if (!lines.has(doc)) continue;
	const detail = JSON.parse(e.detail);
	if (e.kind === 'played') {
		const line = lineAt(doc, e.from_offset);
		if (pendingReplay) {
			check.replays++;
			const lastLine = lineAt(doc, e.to_offset - 1);
			if (pendingReplay.target >= line && pendingReplay.target <= lastLine) check.agreed++;
			pendingReplay = null;
		}
		for (let l = line; l <= lineAt(doc, e.to_offset - 1); l++)
			touch(doc, l, e.session_id, e.at, e.speed);
	} else if (e.kind === 'replay') {
		const target = detail.toPrevious ? detail.line - 1 : detail.line;
		if (target < 0) continue;
		pendingReplay = { target };
		const row = touch(doc, target, e.session_id, e.at, e.speed);
		if (row) row.replays++;
	} else if (e.kind === 'lookup') {
		const row = touch(doc, lineAt(doc, e.from_offset), e.session_id, e.at, e.speed);
		if (row) row.lookups++;
	}
}
const out = [...rows.values()].filter((r) => r.han > 0);
await writeFile(`${dir}/studied-lines.json`, JSON.stringify(out));
console.log(
	JSON.stringify({
		rows: out.length,
		sessions: new Set(out.map((r) => r.session)).size,
		replayTargetCheck: check
	})
);
