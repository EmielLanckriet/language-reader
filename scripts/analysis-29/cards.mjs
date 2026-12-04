// One row per card answer and hardcore drill grade, with FSRS's prediction under the set in force
// and under a candidate set, and what happened to the word since its previous card answer.
// Complements build-rows.mjs, which covers in-context outcomes only.
//
//   node scripts/analysis-29/cards.mjs EXPORT.json PHONE.db CANDIDATE_SET.json OUT_DIR
//
// The replay mirrors replay.ts step for step and is checked against reviewPredictions (expect 0
// mismatches). Read-only; writes OUT_DIR/cards.json.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const [exportPath, dbPath, candidatePath, outDir] = process.argv.slice(2);
if (!outDir) throw new Error('Usage: cards.mjs EXPORT DB CANDIDATE_SET OUT_DIR');
const root = fileURLToPath(new URL('../../', import.meta.url));
const DAY = 86_400_000;
const TZ = 'Europe/Brussels';
const server = await createServer({
	root,
	configFile: false,
	appType: 'custom',
	logLevel: 'error',
	server: { middlewareMode: true, watch: null, hmr: false, ws: false }
});
try {
	const load = (p) => server.ssrLoadModule(p);
	const { evidenceFor, strengthened, reviewPredictions } = await load('/src/lib/domain/memory.ts');
	const { nextState, retrievability } = await load('/src/lib/domain/fsrs6.ts');

	const data = JSON.parse(await readFile(exportPath, 'utf8'));
	const candidate = JSON.parse(await readFile(candidatePath, 'utf8'));
	const sets = { current: data.active, candidate };
	const db = new DatabaseSync(dbPath, { readOnly: true });

	const surface = new Map(
		db
			.prepare('SELECT id, surface FROM lexeme')
			.all()
			.map((r) => [r.id, r.surface])
	);
	const freq = new Map();
	(await readFile(root + 'src/lib/domain/frequency-zh.txt', 'utf8'))
		.split('\n')
		.filter((l) => l && !l.startsWith('#'))
		.forEach((w, i) => freq.has(w) || freq.set(w, i + 1));
	// Every status change, in log order: what made the word active before each answer.
	const changes = new Map();
	for (const r of db
		.prepare(
			'SELECT lexeme_id, status, cause, device_id, device_seq FROM status_change ORDER BY device_id, device_seq'
		)
		.all()) {
		if (!changes.has(r.lexeme_id)) changes.set(r.lexeme_id, []);
		changes.get(r.lexeme_id).push(r);
	}
	// Review encounters by position, for their detail and the queue around them.
	const reviews = db
		.prepare(
			`SELECT device_id, device_seq, at, lexeme_id, detail FROM encounter WHERE kind = 'review' ORDER BY at`
		)
		.all();
	const byPos = new Map();
	reviews.forEach((r, i) => {
		const d = JSON.parse(r.detail);
		const local = new Date(r.at).toLocaleString('sv-SE', { timeZone: TZ });
		byPos.set(`${r.device_id}/${r.device_seq}`, {
			detail: d,
			gapBefore: i > 0 ? (Date.parse(r.at) - Date.parse(reviews[i - 1].at)) / 1000 : null,
			localDate: local.slice(0, 10),
			hour: Number(local.slice(11, 13))
		});
	});
	// Position in the day's queue (cards and drills apart).
	const counter = new Map();
	for (const r of reviews) {
		const p = byPos.get(`${r.device_id}/${r.device_seq}`);
		const key = `${p.localDate} ${p.detail.hardcore !== undefined}`;
		counter.set(key, (counter.get(key) ?? 0) + 1);
		p.nthToday = counter.get(key);
	}

	const rows = [];
	let checked = 0;
	let mismatched = 0;
	for (const { id, history: raw } of data.words) {
		const history = { ...raw, answers: new Map(raw.answers) };
		const found = evidenceFor(history);
		const reading = found.reading;
		const out = new Map();
		for (const [name, set] of Object.entries(sets)) {
			const w = set.weights;
			let memory = reading.seed
				? { stability: reading.seed.stability, difficulty: reading.seed.difficulty }
				: undefined;
			let last = reading.seed ? Date.parse(reading.seed.lastReview) : undefined;
			let latest = last ?? -Infinity;
			let dated = reading.seed?.dateKnown ?? true;
			let since = { seen: 0, taps: 0, seenDays: new Set() };
			let lastCard;
			let lastKind = reading.seed ? 'anki-seed' : 'none';
			let cardsBefore = 0;
			let againsBefore = 0;
			for (const e of reading.evidence) {
				const at = Date.parse(e.at);
				latest = Math.max(latest, at);
				const now = latest;
				if (e.review) {
					const key = `${e.review.deviceId}/${e.review.deviceSeq}`;
					const excluded =
						memory === undefined || last === undefined
							? 'no-prior-memory'
							: !dated
								? 'undated-seed'
								: now - last < DAY
									? 'short-delay'
									: undefined;
					const p = excluded
						? null
						: retrievability(w, Math.max(Math.floor((now - last) / DAY), 0), memory.stability);
					if (!out.has(key))
						out.set(key, {
							word: id,
							surface: surface.get(id) ?? null,
							at: e.at,
							grade: e.rating,
							label: e.rating === 1 ? 0 : 1,
							hardcore: e.hardcore === true,
							excluded: excluded ?? null,
							stability_before: memory?.stability ?? null,
							difficulty_before: memory?.difficulty ?? null,
							days_since_evidence: last === undefined ? null : (now - last) / DAY,
							days_since_card: lastCard === undefined ? null : (now - lastCard) / DAY,
							last_evidence: lastKind,
							seen_since_card: since.seen,
							taps_since_card: since.taps,
							cards_before: cardsBefore,
							agains_before: againsBefore,
							seeded: reading.seed !== undefined
						});
					out.get(key)[`p_${name}`] = p;
					cardsBefore++;
					if (e.rating === 1) againsBefore++;
					lastCard = now;
					since = { seen: 0, taps: 0, seenDays: new Set() };
					lastKind = e.hardcore ? 'drill' : 'card';
				} else if (e.from === 'seen') {
					since.seen++;
					lastKind = 'seen';
				} else if (e.from === 'tap') {
					since.taps++;
					lastKind = 'tap';
				}
				const t = last === undefined ? 0 : Math.floor(now / DAY) - Math.floor(last / DAY);
				const next = nextState(w, memory, Math.max(t, 0), e.rating);
				if (e.from)
					next.stability = strengthened(
						memory?.stability ?? 0,
						next.stability,
						e.from,
						'reading',
						set.strengths,
						e.rewatchDays
					);
				memory = next;
				last = now;
				dated = true;
			}
		}
		// Check the current set's predictions against the app's own.
		const app = reviewPredictions(
			history,
			{ preset: 'x', weights: sets.current.weights, retention: 0.9 },
			sets.current.strengths
		);
		for (const pr of app) {
			if (pr.type !== 'card' || pr.skill !== 'reading') continue;
			const mine = out.get(`${pr.deviceId}/${pr.deviceSeq}`);
			checked++;
			if (
				!mine ||
				(pr.probability ?? -1) - (mine.p_current ?? -1) > 1e-6 ||
				(mine.p_current ?? -1) - (pr.probability ?? -1) > 1e-6
			) {
				mismatched++;
				if (mismatched <= 5)
					console.error(
						JSON.stringify({
							app: pr,
							mine: mine && { p: mine.p_current, ex: mine.excluded, at: mine.at }
						})
					);
			}
		}
		for (const [key, row] of out) {
			const p = byPos.get(key);
			const before = (changes.get(id) ?? []).filter(
				(c) =>
					c.device_id < key.split('/')[0] ||
					(c.device_id === key.split('/')[0] && c.device_seq < Number(key.split('/')[1]))
			);
			const lastChange = before.at(-1);
			const activeCause = [...before].reverse().find((c) => c.status === 'active')?.cause ?? null;
			rows.push({
				...row,
				status_before: lastChange?.status ?? null,
				active_cause: activeCause,
				sentence_shown: p?.detail.sentenceShown ?? null,
				heard: p?.detail.heard ?? null,
				recorded_detail: p ? 'sentenceShown' in p.detail : false,
				gap_before_s: p?.gapBefore ?? null,
				nth_today: p?.nthToday ?? null,
				local_hour: p?.hour ?? null,
				word_chars: row.surface ? [...row.surface].length : null,
				freq_rank: row.surface ? (freq.get(row.surface) ?? 50001) : null
			});
		}
	}
	await mkdir(outDir, { recursive: true });
	await writeFile(`${outDir}/cards.json`, JSON.stringify(rows));
	console.log(JSON.stringify({ rows: rows.length, checked, mismatched }));
} finally {
	await server.close();
}
