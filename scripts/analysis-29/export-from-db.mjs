// The two inputs of build-rows.mjs from a database file pulled off the phone, made by the app's
// own Repository (tuningDataset, exportBody) over a read-only in-memory copy of it.
//
//   node scripts/analysis-29/export-from-db.mjs PHONE.db OUT_DIR
//
// Writes OUT_DIR/reader-fsrs-data.json and OUT_DIR/backup.json. The file itself is never written.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const [dbPath, outDir] = process.argv.slice(2);
if (!dbPath || !outDir)
	throw new Error('Usage: node scripts/analysis-29/export-from-db.mjs DB OUT_DIR');
const root = fileURLToPath(new URL('../../', import.meta.url));
const server = await createServer({
	root,
	configFile: false,
	appType: 'custom',
	logLevel: 'error',
	server: { middlewareMode: true, watch: null, hmr: false, ws: false }
});
try {
	const { loadSqlite } = await server.ssrLoadModule('/src/lib/storage/db.ts');
	const { Repository } = await server.ssrLoadModule('/src/lib/storage/repository.ts');
	const sqlite3 = await loadSqlite();
	const bytes = new Uint8Array(await readFile(dbPath));
	const db = new sqlite3.oo1.DB(':memory:', 'c');
	const p = sqlite3.wasm.allocFromTypedArray(bytes);
	const { capi } = sqlite3;
	const rc = capi.sqlite3_deserialize(
		db.pointer,
		'main',
		p,
		bytes.length,
		bytes.length,
		capi.SQLITE_DESERIALIZE_FREEONCLOSE | capi.SQLITE_DESERIALIZE_RESIZEABLE
	);
	if (rc) throw new Error(`sqlite3_deserialize failed: ${rc}`);
	const repository = new Repository(db);
	await mkdir(outDir, { recursive: true });
	const data = repository.tuningDataset();
	await writeFile(`${outDir}/reader-fsrs-data.json`, JSON.stringify(data));
	const body = repository.exportBody('analysis', new Date().toISOString());
	await writeFile(`${outDir}/backup.json`, JSON.stringify(body));
	console.log(
		JSON.stringify({
			words: data.words.length,
			active: data.active?.id ?? null,
			parameters: data.parameters?.preset ?? null,
			backupFormat: body.format,
			documents: body.documents.length,
			encounters: body.encounters.length
		})
	);
} finally {
	await server.close();
}
