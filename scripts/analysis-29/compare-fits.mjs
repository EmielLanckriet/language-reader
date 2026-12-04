// Fits the current model on a learning-data export and compares it with the set in force and with
// an earlier fitted set on the later period, paired by word as the app does (2026-12-04: fit-3's
// card factor against the fit-2 refit).
//
//   node scripts/analysis-29/compare-fits.mjs DATASET EARLIER_SET.json OUT_DIR

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const [datasetPath, earlierPath, outDir] = process.argv.slice(2);
if (!outDir) throw new Error('Usage: compare-fits.mjs DATASET EARLIER_SET OUT_DIR');
const root = fileURLToPath(new URL('../../', import.meta.url));
const server = await createServer({
	root,
	configFile: false,
	appType: 'custom',
	logLevel: 'error',
	server: { middlewareMode: true, watch: null, hmr: false, ws: false }
});
try {
	const fitm = await server.ssrLoadModule('/src/lib/domain/fit.ts');
	const { clockAmbiguous } = await server.ssrLoadModule('/src/lib/domain/tuning.ts');
	const data = JSON.parse(await readFile(datasetPath, 'utf8'));
	const earlier = JSON.parse(await readFile(earlierPath, 'utf8'));
	const words = fitm.prepareWords(
		data.words
			.filter((w) => !clockAmbiguous(w.history))
			.map((w) => ({ id: w.id, history: { ...w.history, answers: new Map(w.history.answers) } }))
	);
	const current = data.active;
	const cutoff = fitm.cutoffOf(fitm.score(words, current));
	const fitted = fitm.fit(words, current, cutoff);
	const candidate = fitm.score(words, fitted.set);
	const later = (rows, type) => rows.filter((r) => r.at >= cutoff && r.type === type);
	const mean = (rows, key) => rows.reduce((s, r) => s + r[key], 0) / rows.length;
	const summary = (rows) =>
		Object.fromEntries(
			['card', 'in-context'].map((t) => [
				t,
				{
					n: later(rows, t).length,
					observed: mean(later(rows, t), 'label'),
					predicted: mean(later(rows, t), 'probability')
				}
			])
		);
	const versus = (other) => ({
		inContext: fitm.compare(candidate, other, 'in-context', cutoff),
		card: fitm.compare(candidate, other, 'card', cutoff)
	});
	const report = {
		cutoff: new Date(cutoff).toISOString(),
		set: fitted.set,
		gamma: fitted.gamma,
		vsEarlier: versus(fitm.score(words, earlier)),
		vsInForce: versus(fitm.score(words, current)),
		fitted: summary(candidate),
		earlier: summary(fitm.score(words, earlier))
	};
	await writeFile(`${outDir}/compare.json`, JSON.stringify(report, null, 1));
	console.log(
		JSON.stringify(
			{
				vsEarlier: report.vsEarlier,
				vsInForce: report.vsInForce,
				cardStability: fitted.set.strengths.cardStability
			},
			null,
			1
		)
	);
} finally {
	await server.close();
}
