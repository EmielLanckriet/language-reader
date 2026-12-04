// One parameterised harness for browser checks, reusing a single Chrome.
//
// Slice 1 cost ~3h on browser verification by launching 30 browsers and writing 22 near-duplicate
// scripts, and by using fixed sleeps that produced two FALSE failures. So: one Chrome, targets
// opened and closed via /json/new and /json/close, and every wait is a poll against a condition
// with a deadline. Never a sleep.
//
//   node harness.mjs <scenario> --cdp <port> --app <origin>

import { appendFileSync } from 'node:fs';

const args = process.argv.slice(2);
const scenario = args[0];
const cdpPort = Number(valueOf('--cdp') ?? 9222);
const appOrigin = valueOf('--app') ?? 'http://localhost:4173';
const BASE = '/language-reader';

function valueOf(flag) {
	const i = args.indexOf(flag);
	return i === -1 ? undefined : args[i + 1];
}

async function until(describe, condition, timeoutMs = 20000, everyMs = 100) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		try {
			last = await condition();
			if (last) return last;
		} catch (error) {
			last = `threw: ${error.message}`;
		}
		await new Promise((r) => setTimeout(r, everyMs));
	}
	throw new Error(`timed out waiting for ${describe} (last: ${JSON.stringify(last)})`);
}

/** A CDP session against one freshly opened tab. */
/**
 * A new tab's target. `/json/new` first; Chrome for Android 154 answers it with "Could not create
 * new page", so then `Target.createTarget` over the browser connection, which it does support.
 */
async function newTarget(url) {
	const created = await fetch(`http://localhost:${cdpPort}/json/new?${encodeURIComponent(url)}`, {
		method: 'PUT'
	});
	const text = await created.text();
	if (created.ok && text.startsWith('{')) return JSON.parse(text);

	const { webSocketDebuggerUrl } = await (
		await fetch(`http://localhost:${cdpPort}/json/version`)
	).json();
	const browser = new WebSocket(webSocketDebuggerUrl);
	await new Promise((resolve) => browser.addEventListener('open', resolve, { once: true }));
	const targetId = await new Promise((resolve, reject) => {
		browser.addEventListener('message', (event) => {
			const message = JSON.parse(event.data);
			if (message.id !== 1) return;
			if (message.error) reject(new Error(JSON.stringify(message.error)));
			else resolve(message.result.targetId);
		});
		browser.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url } }));
	});
	browser.close();
	return until('the new tab to be listed', async () => {
		const list = await (await fetch(`http://localhost:${cdpPort}/json/list`)).json();
		return list.find((target) => target.id === targetId);
	});
}

async function openTab(url) {
	const target = await newTarget(url);
	const socket = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		socket.addEventListener('open', resolve, { once: true });
		socket.addEventListener('error', reject, { once: true });
	});

	let nextId = 1;
	const pending = new Map();
	let listener = () => {};
	socket.addEventListener('close', () => {
		for (const { reject } of pending.values()) reject(new Error('CDP socket closed'));
		pending.clear();
	});
	socket.addEventListener('message', (event) => {
		const message = JSON.parse(event.data);
		if (message.method) listener(message.method, message.params ?? {});
		if (message.id && pending.has(message.id)) {
			const { resolve, reject } = pending.get(message.id);
			pending.delete(message.id);
			if (message.error) reject(new Error(JSON.stringify(message.error)));
			else resolve(message.result);
		}
	});

	function send(method, params = {}) {
		const id = nextId++;
		return new Promise((resolve, reject) => {
			pending.set(id, { resolve, reject });
			socket.send(JSON.stringify({ id, method, params }));
		});
	}

	async function evaluate(expression) {
		const result = await send('Runtime.evaluate', {
			expression: `(async () => { ${expression} })()`,
			awaitPromise: true,
			returnByValue: true,
			// Without this, a `.click()` evaluated here reports success and the handler does not
			// run: the model scenario sat for five minutes on a button it believed it had pressed,
			// which is the false-failure class this harness exists to avoid. Clicking by hand over
			// CDP *with* a gesture started the download immediately.
			userGesture: true
		});
		if (result.exceptionDetails) {
			throw new Error(result.exceptionDetails.exception?.description ?? 'evaluate threw');
		}
		return result.result.value;
	}

	async function close() {
		socket.close();
		await fetch(`http://localhost:${cdpPort}/json/close/${target.id}`);
	}

	async function goto(path) {
		await send('Page.enable');
		await send('Page.navigate', { url: `${appOrigin}${BASE}${path}` });
		await until('document ready', () => evaluate("return document.readyState === 'complete'"));
	}

	return {
		send,
		evaluate,
		close,
		goto,
		targetId: target.id,
		onEvent: (fn) => {
			listener = fn;
		}
	};
}

const SAVE_BUTTON = `[...document.querySelectorAll("main button")].find((b) => b.textContent.trim() === "Save")`;
// The library links to each document's page (#31); a scenario about reading goes on to the player.
const READ_LINKS = `[...document.querySelectorAll("a")].filter((a) => (a.getAttribute("href") || "").includes("/document/")).length`;
const READ_LINK = `[...document.querySelectorAll("a")].map((a) => a.getAttribute("href")).find((h) => h && h.includes("/document/"))?.replace("/document/", "/read/")`;
// Put first in a condition that waits for the player: an import or a library entry opens the
// document's page, and this presses its Play.
const PLAY = `if (location.pathname.includes('/document/')) { document.querySelector('a.play')?.click(); return null; }`;
// The list is built only outside the stage (issue #1): scenarios reading it open the player there.
const ALL_LINES = `localStorage.setItem('reader.stage', 'false'); return true;`;

// Put first in a condition that waits to have left the player: after 10 s of playing, leaving asks
// the session's questions in a sheet (#32), and this answers it with Later.
const LATER = `const later = [...document.querySelectorAll('.leave-sheet button')].find((b) => b.textContent.trim() === 'Later'); if (later) { later.click(); return null; }`;

// Finish session works like leaving (2026-10-18): the questions after 10 s of reading or playing,
// then the library (Texts for a text). Resolves to 'sheet' when asked, 'left' when gone at once.
async function finishSession(tab) {
	await tab.evaluate(
		`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Finish session').click()`
	);
	return until('finished', () =>
		tab.evaluate(
			`if (document.querySelector('.leave-sheet')) return 'sheet'; return /\\/(texts)?$/.test(location.pathname) ? 'left' : null;`
		)
	);
}

async function finishAndLeave(tab) {
	if ((await finishSession(tab)) === 'sheet') {
		await tab.evaluate(LATER);
		await until('left after Later', () =>
			tab.evaluate(`return /\\/(texts)?$/.test(location.pathname)`)
		);
	}
}

// Past sessions and their questions live under More → Sessions, built once the group is opened.
async function openSessions(tab) {
	await tab.goto('/diagnostics');
	await until('Sessions group', () =>
		tab.evaluate(
			`const group = [...document.querySelectorAll('details.group')].find((d) => d.querySelector('.title')?.textContent === 'Sessions'); if (!group) return false; group.open = true; return true;`
		)
	);
	await until('session cards', () =>
		tab.evaluate(`return !!document.querySelector('.session-card')`)
	);
}

// Import a Termux job the way the reader does: open the library, find it under "New from Termux",
// press Open. The reader service must be serving it (make-fixtures.sh).
async function importFromTermux(tab, title) {
	await tab.send('Storage.clearDataForOrigin', { origin: appOrigin, storageTypes: 'all' });
	await tab.goto('/');
	await until(
		`"${title}" under New from Termux`,
		() =>
			tab.evaluate(`
				const item = [...document.querySelectorAll('.fresh li')].find((li) => li.textContent.includes(${JSON.stringify(title)}));
				if (!item) return null;
				item.querySelector('button').click();
				return true;
			`),
		30000,
		250
	);
}

const scenarios = {
	// Spec 012 (make-fixtures.sh's fixture-tracks-*, a reader service on the build's port with
	// READER_TRANSLATE=scripts/termux/translate.py TRANSLATE_STUB=1). Four checks in one tab:
	// a clean+mixed download imports without asking; a human English track asks, with defaults;
	// leaving the question imports nothing; the English switch changes only the English.
	async tracks() {
		let tab = await openTab('about:blank');
		// The Chinese (no pinyin) of the first lines, which are always built at the top of the list (issue #1: only
		// the lines near the screen are, so a count would change with the English shown).
		const linesShown = `JSON.stringify([...document.querySelectorAll('.lines p')].slice(0, 5).map((p) => [...p.querySelectorAll('.token')].map((t) => { const c = t.cloneNode(true); c.querySelectorAll('rt').forEach((r) => r.remove()); return c.textContent; }).join('')))`;
		try {
			// US1: no question, clean text.
			await importFromTermux(tab, 'Test clip, clean and mixed tracks');
			await tab.evaluate(ALL_LINES);
			const clean = await until(
				'the clean track to open without a question',
				() =>
					tab.evaluate(`
						if (document.querySelector('[role=dialog]')) return { asked: true };
						${PLAY} if (!location.pathname.includes('/read/')) return null;
						const lines = [...document.querySelectorAll('.lines p')].map((p) => p.textContent);
						return lines.length > 5 ? { asked: false, lines: lines.length, roman: lines.filter((l) => l.includes('roman line')).length } : null;
					`),
				60000,
				250
			);

			// A fresh tab: clearing storage under an open video (whose sound and quick English are still
			// being saved) is not something a reader does, and it blocked the library here.
			await tab.close();
			tab = await openTab('about:blank');

			// US2: the question, with the defaults chosen; leaving it imports nothing.
			await importFromTermux(tab, 'Test clip, human English');
			await tab.evaluate(ALL_LINES);
			// At phone width, where the sheet once overflowed sideways (A71, 2026-10-03).
			await tab.send('Emulation.setDeviceMetricsOverride', {
				width: 390,
				height: 844,
				deviceScaleFactor: 2,
				mobile: true
			});
			const asked = await until('the subtitle question', () =>
				tab.evaluate(`
					const sheet = document.querySelector('[role=dialog][aria-label^="Choose subtitles"]');
					if (!sheet) return null;
					const checked = (name) => sheet.querySelector('input[name=' + name + ']:checked')?.value;
					return {
						chinese: checked('chinese'), english: checked('english'), options: sheet.querySelectorAll('input').length,
						fits: sheet.scrollWidth <= sheet.clientWidth && document.documentElement.scrollWidth <= 390,
						widths: { sheet: [sheet.scrollWidth, sheet.clientWidth], page: document.documentElement.scrollWidth },
						wide: [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > 391).slice(0, 6).map((e) => e.tagName + '.' + e.className.toString().split(' ')[0] + ' ' + Math.round(e.getBoundingClientRect().right))
					};
				`)
			);
			await tab.evaluate(
				`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); return true;`
			);
			const left = await until('the question to close, nothing imported', () =>
				tab.evaluate(`
					if (document.querySelector('[role=dialog]')) return null;
					const listed = [...document.querySelectorAll('.fresh li')].some((li) => li.textContent.includes('Test clip, human English'));
					return { onLibrary: !location.pathname.includes('/read/'), listed };
				`)
			);

			// US2 again, confirmed; US3: human lines first, the uncovered line machine-made.
			await tab.evaluate(`
				[...document.querySelectorAll('.fresh li')].find((li) => li.textContent.includes('Test clip, human English')).querySelector('button').click();
				return true;
			`);
			await until('the question again', () =>
				tab.evaluate(`
					const button = [...document.querySelectorAll('[role=dialog] button')].find((b) => b.textContent.trim() === 'Import');
					if (!button) return null;
					button.click();
					return true;
				`)
			);
			const english = await until(
				'human English beside the Chinese, the uncovered line left empty',
				() =>
					tab.evaluate(`
						${PLAY} if (!location.pathname.includes('/read/')) return null;
						const all = document.querySelector('.all-english input');
						if (!all) return null;
						if (!all.checked) all.click();
						const lines = [...document.querySelectorAll('.lines p')];
						const texts = lines.map((p) => p.querySelector('.english')?.textContent ?? '');
						if (!texts[0] || !texts[2]) return null;
						return {
							first: texts[0], second: texts[1], third: texts[2],
							humanTitle: lines[0].querySelector('.english')?.title ?? ''
						};
					`),
				60000,
				250
			);
			// The track re-cut over the lines in the dictionary worker (translation/recut.ts), kept.
			const recut = await until(
				'the re-cut English kept beside the video',
				() =>
					tab.evaluate(`
					const id = location.pathname.split('/').pop();
					try {
						const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('media')).getDirectoryHandle(id);
						const kept = JSON.parse(await (await (await dir.getFileHandle('recut-english.json')).getFile()).text());
						return { track: kept.track, first: kept.lines[0], third: kept.lines[2] };
					} catch { return null; }
				`),
				30000,
				250
			);
			const choice = await tab.evaluate(`
				return fetch('http://127.0.0.1:18765/downloads/fixture-tracks-english/choice.json').then((r) => r.ok ? r.json() : null);
			`);
			// Beside a human track nothing is machine-translated, on the page or in Termux.
			const termuxTranslated = await tab.evaluate(`
				return fetch('http://127.0.0.1:18765/downloads/fixture-tracks-english/translate.json').then((r) => r.ok);
			`);

			// US4: switching the English leaves the Chinese lines as they were.
			const before = await tab.evaluate(`return ${linesShown}`);
			await tab.evaluate(`
				const select = document.querySelector('.english-choice select');
				select.value = 'none';
				select.dispatchEvent(new Event('change', { bubbles: true }));
				return true;
			`);
			const none = await until('no English after choosing None', () =>
				tab.evaluate(
					`return document.querySelectorAll('.lines .english').length === 0 ? { lines: ${linesShown} } : null;`
				)
			);
			await tab.goto(
				(await tab.evaluate('return location.pathname')).replace(/^\/language-reader/, '')
			);
			const kept = await until('the choice to survive a reload', () =>
				tab.evaluate(`
					const select = document.querySelector('.english-choice select');
					return select ? { value: select.value, lines: ${linesShown} } : null;
				`)
			);
			return {
				pass:
					clean.asked === false &&
					clean.roman === 0 &&
					asked.chinese === 'track.zh.vtt' &&
					asked.english === 'track.en.vtt' &&
					asked.fits &&
					left.onLibrary &&
					left.listed &&
					english.first === 'Human English for line 1' &&
					english.third === 'Human English for lines 2 and 3' &&
					english.second === '' &&
					recut.track === 'track.en.vtt' &&
					recut.first === 'Human English for line 1' &&
					recut.third === 'Human English for lines 2 and 3' &&
					termuxTranslated === false &&
					english.humanTitle.includes('English subtitles') &&
					choice?.english === 'track.en.vtt' &&
					none.lines === before &&
					kept.value === 'none' &&
					kept.lines === before,
				clean,
				asked,
				left,
				english,
				recut,
				choice,
				termuxTranslated,
				before,
				none,
				kept
			};
		} finally {
			await tab.close();
		}
	},

	async cardaudio() {
		const { writeFileSync } = await import('node:fs');
		const tab = await openTab('about:blank');
		try {
			await tab.send('Emulation.setDeviceMetricsOverride', {
				width: 390,
				height: 844,
				deviceScaleFactor: 1,
				mobile: true
			});
			await tab.send('Network.enable');
			await tab.send('Network.setBlockedURLs', { urls: ['*huggingface.co*', '*hf.co*'] });
			await tab.send('Page.addScriptToEvaluateOnNewDocument', {
				source: `const OriginalAudio=window.Audio;window.__cardAudio=[];window.Audio=function(...args){const audio=new OriginalAudio(...args);window.__cardAudio.push(audio);return audio;};`
			});
			await tab.goto('/diagnostics');
			await until('Anki import', () =>
				tab.evaluate(`return !!document.querySelector('input[aria-label="Anki export"]')`)
			);
			await tab.evaluate(
				`const payload={format:2,profile:'Verification',collectionModified:'2020-01-01T00:00:00Z',exportedAt:'2020-01-01T00:00:00Z',words:[{word:'学习',level:'learning',stability:1,type:2,lapses:0,suspended:false,difficulty:5,lastReview:'2020-01-01T00:00:00Z'}]};const input=document.querySelector('input[aria-label="Anki export"]');const transfer=new DataTransfer();transfer.items.add(new File([JSON.stringify(payload)],'words.json'));input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}));`
			);
			await until('schedule preview', () =>
				tab.evaluate(
					`return [...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Import')`
				)
			);
			await tab.evaluate(
				`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Import').click()`
			);
			await until('seed imported', () =>
				tab.evaluate(`return document.body.textContent.includes('Imported:')`)
			);
			await tab.evaluate(`
    const pcm=new ArrayBuffer(44+16000*2*2);const view=new DataView(pcm);const write=(at,text)=>[...text].forEach((c,i)=>view.setUint8(at+i,c.charCodeAt(0)));write(0,'RIFF');view.setUint32(4,pcm.byteLength-8,true);write(8,'WAVEfmt ');view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);view.setUint32(24,16000,true);view.setUint32(28,32000,true);view.setUint16(32,2,true);view.setUint16(34,16,true);write(36,'data');view.setUint32(40,pcm.byteLength-44,true);
    for(let i=0;i<32000;i++)view.setInt16(44+i*2,Math.sin(i*2*Math.PI*440/16000)*1000,true);
    const hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',pcm))].map(b=>b.toString(16).padStart(2,'0')).join('');const name=hash+'.wav';
    const manifest={format:'reader-anki-examples',version:1,examples:[{key:'verification:1',profile:'Verification',noteId:'1',word:'学习',text:'我们学习中文。',translation:'We study Chinese.',pinyin:'wǒ men xué xí zhōng wén',original:{},wordAudio:name,sentenceAudio:name}],audio:[{name,id:hash,size:pcm.byteLength,mime:'audio/wav'}]};
    const parts=[];for(const [entryName,data] of [['examples.json',new TextEncoder().encode(JSON.stringify(manifest))],['audio/'+name,new Uint8Array(pcm)]]){const h=new Uint8Array(512);const put=(at,text)=>h.set(new TextEncoder().encode(text),at);put(0,entryName);put(124,data.length.toString(8).padStart(11,'0')+'\\0');h.fill(32,148,156);h[156]=48;put(148,h.reduce((a,b)=>a+b,0).toString(8).padStart(6,'0')+'\\0 ');parts.push(h,data,new Uint8Array((512-data.length%512)%512));}parts.push(new Uint8Array(1024));
    const transfer=new DataTransfer();transfer.items.add(new File(parts,'examples.tar'));const input=document.querySelector('input[accept=".tar"]');input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}));
   `);
			await until('example preview', () =>
				tab.evaluate(
					`return [...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Import examples and audio')`
				)
			);
			await tab.evaluate(
				`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Import examples and audio').click()`
			);
			await until('examples imported', () =>
				tab.evaluate(`return document.body.textContent.includes('Examples ready.')`)
			);
			await tab.goto('/cards');
			await until('Anki example', () =>
				tab.evaluate(`return !!document.querySelector('.card .sentence')`)
			);
			await tab.evaluate(`document.querySelector('.reveal').click()`);
			await until('sentence audio ready', () =>
				tab.evaluate(
					`return [...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Hear sentence')?.disabled===false`
				)
			);
			await tab.evaluate(
				`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Hear sentence').click()`
			);
			await until('audio playing', () =>
				tab.evaluate(
					`const error=document.querySelector('[role="status"].audio-note')?.textContent;if(error)throw new Error(error);if(window.__cardAudio.some(a=>!a.paused&&a.currentTime>0))return true;throw new Error(JSON.stringify(window.__cardAudio.map(a=>({paused:a.paused,time:a.currentTime,src:a.src,state:a.readyState,error:a.error?.message}))))`
				)
			);
			await until('audio ended', () =>
				tab.evaluate(`return window.__cardAudio.length>0&&window.__cardAudio.every(a=>a.paused)`)
			);
			const result = await tab.evaluate(
				`return {english:document.querySelector('.english').textContent,width:document.documentElement.scrollWidth,viewport:innerWidth,recordings:window.__cardAudio.length}`
			);
			const shot = await tab.send('Page.captureScreenshot', { format: 'png' });
			writeFileSync('/tmp/reader-context-card.png', Buffer.from(shot.data, 'base64'));
			await tab.evaluate(
				`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Hear word').click()`
			);
			await until('word audio playing', () =>
				tab.evaluate(
					`const error=document.querySelector('[role="status"].audio-note')?.textContent;if(error)throw new Error(error);if(window.__cardAudio.some(a=>!a.paused&&a.currentTime>0))return true;throw new Error(JSON.stringify(window.__cardAudio.map(a=>({paused:a.paused,time:a.currentTime,src:a.src,state:a.readyState,error:a.error?.message}))))`
				)
			);
			await tab.evaluate(`document.querySelector('.g4').click()`);
			await until('grade and stop', () =>
				tab.evaluate(
					`return !!document.querySelector('.empty')&&window.__cardAudio.every(a=>a.paused)`
				)
			);
			// #37: the review records what the card gave before the grade; both recordings were
			// played after Show answer. Read back through the export, as the fit would see it.
			await tab.goto('/cards/tuning');
			await until('export offered', () =>
				tab.evaluate(
					`return [...document.querySelectorAll('button')].some(b => b.textContent === 'Export learning data')`
				)
			);
			await tab.evaluate(`
				const original = URL.createObjectURL;
				URL.createObjectURL = function(blob) {
					window.tuningExport = blob.text();
					return original.call(URL, blob);
				};
				[...document.querySelectorAll('button')].find(b => b.textContent === 'Export learning data').click();
			`);
			await until('export made', () => tab.evaluate('return !!window.tuningExport'));
			const exported = await tab.evaluate('return JSON.parse(await window.tuningExport)');
			const reviews = exported.words.flatMap((w) =>
				w.history.events.filter((e) => e.kind === 'review').map((e) => e.detail)
			);
			const help = reviews.map(({ sentenceShown, heard }) => ({ sentenceShown, heard }));
			const helpRecorded =
				JSON.stringify(help) ===
				JSON.stringify([{ sentenceShown: true, heard: { sentence: 'back', word: 'back' } }]);
			return {
				pass:
					result.english === 'We study Chinese.' && result.width <= result.viewport && helpRecorded,
				...result,
				gradeStoppedPlayback: true,
				help
			};
		} finally {
			await tab.close();
		}
	},

	async cardlayout() {
		const { writeFileSync } = await import('node:fs');
		const tab = await openTab('about:blank');
		try {
			await tab.send('Emulation.setDeviceMetricsOverride', {
				width: 390,
				height: 844,
				deviceScaleFactor: 1,
				mobile: true
			});
			await tab.goto('/add');
			await until('paste field', () => tab.evaluate('return !!document.querySelector("textarea")'));
			await tab.evaluate(
				`const area=document.querySelector('textarea');area.value='我们每天学习中文。';area.dispatchEvent(new Event('input',{bubbles:true}));`
			);
			await until('save enabled', () => tab.evaluate(`return ${SAVE_BUTTON}?.disabled===false`));
			await tab.evaluate(`${SAVE_BUTTON}.click()`);
			const link = await until('saved text', () => tab.evaluate(`return ${READ_LINK}`));
			await tab.goto(link.replace(BASE, ''));
			await until('word to look up', () =>
				tab.evaluate(
					`const word=[...document.querySelectorAll('.reading button.token')].find(b=>{const c=b.cloneNode(true);c.querySelectorAll('rt').forEach(e=>e.remove());return c.textContent==='学习';});if(!word)return false;word.click();return true;`
				)
			);
			await until('word sheet', () =>
				tab.evaluate(`return !!document.querySelector('.sheet button[aria-label="Cancel"]')`)
			);
			// The status buttons load the word's status first (spec 019).
			const sheetChoices = await until('status buttons', () =>
				tab.evaluate(
					`const c=[...document.querySelectorAll('.sheet .choice')].map(b=>b.textContent.replace(/\\s+/g,' ').trim());return c.length?c:null`
				)
			);
			await tab.evaluate(`document.querySelector('.sheet button[aria-label="Cancel"]').click()`);
			await finishAndLeave(tab);
			await tab.goto('/cards');
			await until('card and pinyin', () =>
				tab.evaluate(
					`return document.querySelector('.hanzi')?.textContent==='学习' && document.querySelector('.sentence-pinyin')?.textContent.includes('wǒ')`
				)
			);
			await tab.evaluate(`document.querySelector('.card').scrollIntoView({block:'start'})`);
			const front = await tab.evaluate(
				`return {extras:['Recall the meaning','In context','Review settings','Learning data','Again if you needed'].filter(t=>document.body.textContent.includes(t)),heading:!!document.querySelector('h1'),word:document.querySelector('.hanzi').textContent,hidden:!document.querySelector('.answer'),english:!!document.querySelector('.english'),pinyin:document.querySelector('.word-pinyin').textContent,sentencePinyin:document.querySelector('.sentence-pinyin').textContent,hear:[...document.querySelectorAll('.audio-actions button')].map(b=>b.textContent.trim()),width:document.documentElement.scrollWidth,viewport:innerWidth}`
			);
			let shot = await tab.send('Page.captureScreenshot', { format: 'png' });
			writeFileSync('/tmp/reader-card-front.png', Buffer.from(shot.data, 'base64'));
			await tab.evaluate(`document.querySelector('.reveal').click()`);
			await until('dictionary meaning', () =>
				tab.evaluate(`return !!document.querySelector('.answer .meaning')`)
			);
			const back = await tab.evaluate(
				`return {pinyin:document.querySelector('.word-pinyin').textContent,meaning:document.querySelector('.meaning').textContent,grades:[...document.querySelectorAll('.grade')].map(b=>b.textContent),width:document.documentElement.scrollWidth}`
			);
			for (const theme of ['light', 'dark']) {
				await tab.send('Emulation.setEmulatedMedia', {
					features: [{ name: 'prefers-color-scheme', value: theme }]
				});
				shot = await tab.send('Page.captureScreenshot', { format: 'png' });
				writeFileSync('/tmp/reader-card-back-' + theme + '.png', Buffer.from(shot.data, 'base64'));
			}
			// Retire, then Undo; Ignore, then Undo: the card leaves the queue and comes back (spec 019).
			const leaveAndUndo = async (button, word) => {
				await tab.evaluate(`document.querySelector('.${button}').click()`);
				const note = await until(`card ${word}`, () =>
					tab.evaluate(
						`return !document.querySelector('.hanzi') && /${word}/.test(document.body.textContent) ? [...document.querySelectorAll('[role=status]')].find(e=>/${word}/.test(e.textContent)).textContent.replace(/\\s+/g,' ').trim() : null`
					)
				);
				await tab.evaluate(
					`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Undo').click()`
				);
				await until(`card back after undoing ${word}`, () =>
					tab.evaluate(`return document.querySelector('.hanzi')?.textContent==='学习'`)
				);
				return note;
			};
			const retired = await leaveAndUndo('retire', 'retired');
			const ignored = await leaveAndUndo('ignore', 'ignored');
			await tab.evaluate(`document.querySelector('.reveal').click()`);
			await tab.evaluate(`document.querySelector('.g4').click()`);
			await until('review recorded', () =>
				tab.evaluate(
					`return document.querySelector('.empty')?.textContent.includes('Done for now')`
				)
			);
			await tab.goto('/diagnostics');
			await until('More groups', () =>
				tab.evaluate(`return document.querySelectorAll('details.group').length > 0`)
			);
			const more = await tab.evaluate(
				`return {groups:[...document.querySelectorAll('details.group > summary .title')].map(t=>t.textContent),open:document.querySelectorAll('details.group[open]').length,width:document.documentElement.scrollWidth}`
			);
			shot = await tab.send('Page.captureScreenshot', { format: 'png' });
			writeFileSync('/tmp/reader-more.png', Buffer.from(shot.data, 'base64'));
			return {
				// Issue #7: sound and pinyin are on the front, meanings and English only on the back.
				pass:
					// A new word is retired, so the sheet offers Ignore only (Retire is for active words).
					sheetChoices.length === 1 &&
					sheetChoices[0].startsWith('Ignore') &&
					retired.includes('retired') &&
					ignored.includes('ignored') &&
					more.groups.length === 6 &&
					more.groups[1] === 'Cards' &&
					front.extras.length === 0 &&
					!front.heading &&
					more.open === 0 &&
					more.width === front.viewport &&
					front.hidden &&
					!front.english &&
					front.pinyin.includes('xué') &&
					front.sentencePinyin.includes('xué') &&
					front.hear.includes('Hear word') &&
					front.hear.includes('Hear sentence') &&
					front.width === front.viewport &&
					back.width === front.viewport &&
					back.pinyin.includes('xué') &&
					back.grades.join(',') === 'Again,Hard,Good,Easy',
				front,
				back,
				sheetChoices,
				retired,
				ignored,
				more,
				reviewRecorded: true
			};
		} finally {
			await tab.close();
		}
	},
	// Issue #59: More → Cards → Clean up cards. Three words looked up and graded on Cards become
	// active; the page proposes 四十 (a number) for ignoring and 蛋糕 and 野猪 (rare, a day stable)
	// for retiring; a tapped word shows its line; Apply empties the lists and Undo brings them back.
	async cleanup() {
		const { writeFileSync } = await import('node:fs');
		const tab = await openTab('about:blank');
		const WORDS = ['四十', '蛋糕', '野猪'];
		try {
			await tab.send('Emulation.setDeviceMetricsOverride', {
				width: 390,
				height: 844,
				deviceScaleFactor: 1,
				mobile: true
			});
			await tab.goto('/add');
			await until('paste field', () => tab.evaluate('return !!document.querySelector("textarea")'));
			await tab.evaluate(
				`const area=document.querySelector('textarea');area.value='我买了四十块蛋糕，看见野猪。';area.dispatchEvent(new Event('input',{bubbles:true}));`
			);
			await until('save enabled', () => tab.evaluate(`return ${SAVE_BUTTON}?.disabled===false`));
			await tab.evaluate(`${SAVE_BUTTON}.click()`);
			const link = await until('saved text', () => tab.evaluate(`return ${READ_LINK}`));
			await tab.goto(link.replace(BASE, ''));
			for (const form of WORDS) {
				await until(`${form} to look up`, () =>
					tab.evaluate(
						`const word=[...document.querySelectorAll('.reading button.token')].find(b=>{const c=b.cloneNode(true);c.querySelectorAll('rt').forEach(e=>e.remove());return c.textContent===${JSON.stringify(form)};});if(!word)return false;word.click();return true;`
					)
				);
				await until(`${form} sheet`, () =>
					tab.evaluate(`return !!document.querySelector('.sheet button[aria-label="Cancel"]')`)
				);
				await tab.evaluate(`document.querySelector('.sheet button[aria-label="Cancel"]').click()`);
				await until(`${form} sheet closed`, () =>
					tab.evaluate(`return !document.querySelector('.sheet')`)
				);
			}
			await finishAndLeave(tab);
			// A first Cards review makes a word active (spec 019).
			await tab.goto('/cards');
			const graded = [];
			for (let i = 0; i < 10; i++) {
				const state = await until('a card or the end', () =>
					tab.evaluate(
						`return document.querySelector('.hanzi')?.textContent || (document.querySelector('.empty') ? 'END' : null)`
					)
				);
				if (state === 'END') break;
				graded.push(state);
				await tab.evaluate(`document.querySelector('.reveal').click()`);
				await until('grades', () => tab.evaluate(`return !!document.querySelector('.g3')`));
				await tab.evaluate(`document.querySelector('.g3').click()`);
				await until('next card', () =>
					tab.evaluate(
						`return document.querySelector('.hanzi')?.textContent !== ${JSON.stringify(state)} || !!document.querySelector('.empty')`
					)
				);
			}
			await tab.goto('/diagnostics');
			const linked = await until('Clean up cards link', () =>
				tab.evaluate(
					`return [...document.querySelectorAll('a')].find(a=>a.textContent.trim()==='Clean up cards')?.getAttribute('href') ?? null`
				)
			);
			await tab.goto('/cards/cleanup');
			const lists = `return document.querySelector('.apply') ? Object.fromEntries([...document.querySelectorAll('section, details')].map(s=>[s.querySelector('h2, summary').textContent.split(':')[0].trim(), [...s.querySelectorAll('li .form')].map(b=>b.textContent)])) : null`;
			const before = await until('the proposals', () => tab.evaluate(lists), 30000);
			const applyLabel = await tab.evaluate(
				`return document.querySelector('.apply button').textContent.trim()`
			);
			await tab.evaluate(
				`[...document.querySelectorAll('li .form')].find(b=>b.textContent==='蛋糕').click()`
			);
			const line = await until('蛋糕 line', () =>
				tab.evaluate(`return document.querySelector('li .line mark')?.textContent ?? null`)
			);
			const width = await tab.evaluate(`return [document.documentElement.scrollWidth, innerWidth]`);
			const shot = await tab.send('Page.captureScreenshot', { format: 'png' });
			writeFileSync('/tmp/reader-cleanup.png', Buffer.from(shot.data, 'base64'));
			await tab.evaluate(`document.querySelector('.apply button').click()`);
			const done = await until('applied', () =>
				tab.evaluate(
					`return document.querySelector('.done')?.textContent.replace(/\\s+/g,' ').trim() ?? null`
				)
			);
			const after = await until('the lists after Apply', () => tab.evaluate(lists));
			await tab.evaluate(`document.querySelector('.done button').click()`);
			await until('undone', () => tab.evaluate(`return !document.querySelector('.done')`));
			const undone = await until('the lists after Undo', () => tab.evaluate(lists));
			const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
			return {
				pass:
					WORDS.every((w) => graded.includes(w)) &&
					linked?.endsWith('/cards/cleanup') &&
					same(before.Ignore, ['四十']) &&
					same([...before.Retire].sort(), ['蛋糕', '野猪'].sort()) &&
					applyLabel === 'Apply: retire 2, ignore 1' &&
					line === '蛋糕' &&
					width[0] === width[1] &&
					done.startsWith('Retired 2, ignored 1.') &&
					Object.values(after).every((list) => list.length === 0) &&
					same(undone, before),
				graded,
				linked,
				before,
				applyLabel,
				line,
				width,
				done,
				after,
				undone
			};
		} finally {
			await tab.close();
		}
	},

	async wordlist() {
		const { writeFileSync } = await import('node:fs');
		const tab = await openTab('about:blank');
		try {
			await tab.send('Emulation.setDeviceMetricsOverride', {
				width: 390,
				height: 844,
				deviceScaleFactor: 1,
				mobile: true
			});
			await tab.goto('/add');
			await until('paste field', () => tab.evaluate('return !!document.querySelector("textarea")'));
			await tab.evaluate(
				`const area=document.querySelector('textarea');area.value='我们每天学习中文。';area.dispatchEvent(new Event('input',{bubbles:true}));`
			);
			await until('save enabled', () => tab.evaluate(`return ${SAVE_BUTTON}?.disabled===false`));
			await tab.evaluate(`${SAVE_BUTTON}.click()`);
			const link = await until('saved text', () => tab.evaluate(`return ${READ_LINK}`));
			await tab.goto(link.replace(BASE, ''));
			await until('word to look up', () =>
				tab.evaluate(
					`const word=[...document.querySelectorAll('.reading button.token')].find(b=>{const c=b.cloneNode(true);c.querySelectorAll('rt').forEach(e=>e.remove());return c.textContent==='学习';});if(!word)return false;word.click();return true;`
				)
			);
			await until('word sheet', () =>
				tab.evaluate(`return !!document.querySelector('.sheet button[aria-label="Cancel"]')`)
			);
			await tab.evaluate(`document.querySelector('.sheet button[aria-label="Cancel"]').click()`);
			await finishAndLeave(tab);
			await tab.goto('/progress');
			const ROW = `[...document.querySelectorAll('.words .body .row')].find(r=>r.querySelector('.word')?.textContent==='学习')`;
			const row = () =>
				tab.evaluate(
					`const r=${ROW};return r?[...r.querySelectorAll('.cell')].map(c=>c.textContent.trim()):null`
				);
			const first = await until('学习 listed with pinyin', async () => {
				const cells = await row();
				return cells && !cells.includes('…') ? cells : null;
			});
			const search = (text) =>
				tab.evaluate(
					`const s=document.querySelector('.words input[type=search]');s.value=${JSON.stringify(text)};s.dispatchEvent(new Event('input',{bubbles:true}));`
				);
			const words = () =>
				tab.evaluate(
					`return [...document.querySelectorAll('.words .body .row .word')].map(w=>w.textContent)`
				);
			await search('xuexi');
			const byPinyin = await until('pinyin search', async () => {
				const found = await words();
				return found.length > 0 && found.every((w) => w === '学习') ? found : null;
			});
			await search('study');
			const byMeaning = await until('meaning search', async () => {
				const found = await words();
				return found.includes('学习') ? found : null;
			});
			await search('');
			// Columns: add Stability; the choice survives a reload.
			await tab.evaluate(
				`[...document.querySelectorAll('.words button')].find(b=>b.textContent.trim()==='Columns').click()`
			);
			await until('column choices', () =>
				tab.evaluate(`return document.querySelectorAll('.columns input').length > 0`)
			);
			await tab.evaluate(
				`[...document.querySelectorAll('.columns label')].find(l=>l.textContent.trim()==='Stability').querySelector('input').click()`
			);
			const headers = () =>
				tab.evaluate(
					`return [...document.querySelectorAll('.words .head .cell')].map(c=>c.textContent.replace(/[↑↓]/g,'').trim())`
				);
			const added = await until('Stability column', async () => {
				const found = await headers();
				return found.includes('Stability') ? found : null;
			});
			await tab.goto('/progress');
			const kept = await until('columns after reload', async () => {
				const found = await headers();
				return found.length > 1 ? found : null;
			});
			const width = await tab.evaluate(
				`return {page:document.documentElement.scrollWidth,viewport:innerWidth}`
			);
			await tab.evaluate(`${ROW}.scrollIntoView({block:'center'})`);
			let shot = await tab.send('Page.captureScreenshot', { format: 'png' });
			writeFileSync('/tmp/reader-words-list.png', Buffer.from(shot.data, 'base64'));
			await tab.evaluate(`${ROW}.click()`);
			const sheet = await until('detail sheet', () =>
				tab.evaluate(
					`const s=document.querySelector('[role=dialog][aria-label="About 学习"]');if(!s||/Finding where|Looking up/.test(s.textContent)||!s.querySelector('.choice'))return null;return {headings:[...s.querySelectorAll('h3')].map(h=>h.textContent),text:s.textContent.replace(/\\s+/g,' '),buttons:[...s.querySelectorAll('button')].map(b=>b.textContent.trim())}`
				)
			);
			for (const theme of ['light', 'dark']) {
				await tab.send('Emulation.setEmulatedMedia', {
					features: [{ name: 'prefers-color-scheme', value: theme }]
				});
				shot = await tab.send('Page.captureScreenshot', { format: 'png' });
				writeFileSync(
					'/tmp/reader-words-sheet-' + theme + '.png',
					Buffer.from(shot.data, 'base64')
				);
			}
			// Spec 019: Ignore from the detail, shown in the list, and undone back to Retired.
			const pressStatus = (label) =>
				tab.evaluate(
					`[...document.querySelectorAll('[role=dialog] .choice')].find(b=>b.textContent.trim().startsWith('${label}')).click()`
				);
			const deckOfRow = `${ROW}.textContent`;
			await pressStatus('Ignore');
			const ignoredRow = await until('row ignored', () =>
				tab.evaluate(`return ${deckOfRow}.includes('Ignored') ? ${deckOfRow} : null`)
			);
			await pressStatus('Ignored ✓');
			const undoneRow = await until('row retired again', () =>
				tab.evaluate(`return ${deckOfRow}.includes('Retired') ? ${deckOfRow} : null`)
			);
			await tab.evaluate(
				`[...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent.trim()==='Close').click()`
			);
			const closed = await until('sheet closed', () =>
				tab.evaluate(`return !document.querySelector('[role=dialog]')`)
			);
			return {
				// Issue #47, spec 019: the sheet's buttons are Ignore and Close.
				pass:
					first[0] === '学习' &&
					first.includes('Retired') &&
					!!ignoredRow &&
					!!undoneRow &&
					/x[uú]é?\s?x[ií]/.test(first[1]) &&
					byPinyin.length === 1 &&
					byMeaning.includes('学习') &&
					added.includes('Stability') &&
					kept.includes('Stability') &&
					width.page === width.viewport &&
					sheet.headings.includes('Reading') &&
					sheet.headings.includes('Met in') &&
					sheet.text.includes('我们每天学习中文') &&
					sheet.buttons.length === 2 &&
					sheet.buttons[0].startsWith('Ignore') &&
					sheet.buttons[1] === 'Close' &&
					closed,
				first,
				byPinyin,
				byMeaning,
				added,
				kept,
				width,
				sheet
			};
		} finally {
			await tab.close();
		}
	},
	async leaving() {
		const { writeFileSync } = await import('node:fs');
		const tab = await openTab('about:blank');
		const path = () => tab.evaluate('return location.pathname');
		const sheet = () => tab.evaluate(`return !!document.querySelector('.leave-sheet')`);
		const openText = async () => {
			await tab.evaluate(`document.querySelector('.library a[href*="/document/"]').click()`);
			await until('reading text', () =>
				tab.evaluate(`${PLAY} return !!document.querySelector('.reading button.token')`)
			);
			await tab.evaluate(
				`document.querySelector('.reading').scrollIntoView({block:'center'});window.readSince=Date.now();`
			);
		};
		const readFor = (ms) =>
			until(
				`${ms} ms of reading`,
				() => tab.evaluate(`return Date.now()-window.readSince >= ${ms}`),
				ms + 10000,
				500
			);
		const tapBack = () => tab.evaluate(`document.querySelector('a.back').click()`);
		try {
			await tab.send('Emulation.setDeviceMetricsOverride', {
				width: 390,
				height: 844,
				deviceScaleFactor: 1,
				mobile: true
			});
			await tab.goto('/add');
			await until('paste field', () => tab.evaluate('return !!document.querySelector("textarea")'));
			await tab.evaluate(
				`const area=document.querySelector('textarea');area.value='我们学习中文。今天有一点进步，明天继续。';area.dispatchEvent(new Event('input',{bubbles:true}));`
			);
			await until('save enabled', () => tab.evaluate(`return ${SAVE_BUTTON}?.disabled===false`));
			await tab.evaluate(`${SAVE_BUTTON}.click()`);
			await until('saved text', () => tab.evaluate(`return ${READ_LINK}`));
			await tab.goto('/texts');
			await until('text listed', () =>
				tab.evaluate(`return !!document.querySelector('.library a[href*="/document/"]')`)
			);

			// 1. ← Texts after 10 s of reading asks (36 s read here), and stays until Done.
			console.log('leaving: reading 36 s, then ← Texts');
			await openText();
			await readFor(36000); // over 10 s counts: a text is read after 2 s on screen
			await tapBack();
			await until('sheet on leaving', sheet);
			if (!(await path()).includes('/read/')) throw new Error('Left before the sheet was answered');
			const shot = await tab.send('Page.captureScreenshot', { format: 'png' });
			writeFileSync('/tmp/reader-leaving-light.png', Buffer.from(shot.data, 'base64'));
			const width = await tab.evaluate(
				'return {body:document.documentElement.scrollWidth,viewport:innerWidth}'
			);
			await tab.evaluate(
				`[...document.querySelectorAll('.leave-sheet .answer-options button')].find(b=>b.textContent.trim().startsWith('Just')).click()`
			);
			await until('answer saved in sheet', () =>
				tab.evaluate(
					`return document.querySelector('.leave-sheet').innerText.includes('Current answer: Just')`
				)
			);
			await tab.evaluate(
				`[...document.querySelectorAll('.leave-sheet button')].find(b=>b.textContent.trim()==='Done').click()`
			);
			await until(
				'arrived at Texts',
				async () => (await path()).endsWith('/texts') && !(await sheet())
			);

			// 2. The answer is the session's, under More → Sessions.
			await openSessions(tab);
			await until('answer under Sessions', () =>
				tab.evaluate(
					`return document.querySelector('.session-card summary')?.textContent.includes('Feedback saved')`
				)
			);

			// 3. A short visit leaves without asking.
			await tab.goto('/texts');
			await until('text listed again', () =>
				tab.evaluate(`return !!document.querySelector('.library a[href*="/document/"]')`)
			);
			await openText();
			await tapBack();
			await until('short visit left', async () => (await path()).endsWith('/texts'));
			if (await sheet()) throw new Error('A short visit asked');

			// 4. Back (Android's back button) asks too, and Later goes back.
			console.log('leaving: reading 36 s, then back');
			await openText();
			await readFor(36000); // over 10 s counts: a text is read after 2 s on screen
			await tab.evaluate('history.back()');
			await until('sheet on back', sheet);
			if (!(await path()).includes('/read/')) throw new Error('Back left before the sheet');
			await tab.evaluate(
				`[...document.querySelectorAll('.leave-sheet button')].find(b=>b.textContent.trim()==='Later').click()`
			);
			// Back follows history: to the text's page, which the library opened (#31).
			await until(
				'went back',
				async () => (await path()).includes('/document/') && !(await sheet())
			);
			return { pass: width.body <= width.viewport, width };
		} catch (error) {
			return {
				pass: false,
				error: error.message,
				path: await path().catch(() => '?'),
				page: await tab.evaluate('return document.body.innerText.slice(0, 600)')
			};
		} finally {
			await tab.close();
		}
	},
	async leavingvideo() {
		const { writeFileSync } = await import('node:fs');
		const tab = await openTab('about:blank');
		const path = () => tab.evaluate('return location.pathname');
		const sheet = () => tab.evaluate(`return !!document.querySelector('.leave-sheet')`);
		// Under its own question when given.
		const choose = (label, question) =>
			tab.evaluate(
				question
					? `const q=[...document.querySelectorAll('.leave-sheet .question')].find(p=>p.textContent.includes(${JSON.stringify(question)}));[...q.nextElementSibling.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(label)}).click()`
					: `[...document.querySelectorAll('.leave-sheet .answer-options button')].find(b=>b.textContent.trim()===${JSON.stringify(label)}).click()`
			);
		try {
			await tab.send('Emulation.setDeviceMetricsOverride', {
				width: 390,
				height: 844,
				deviceScaleFactor: 1,
				mobile: true
			});
			await importFromTermux(tab, 'Test clip, 45 s');
			await until(
				'the video to be playable',
				() =>
					tab.evaluate(`${PLAY} return document.querySelector('video')?.readyState >= 2 || null;`),
				30000,
				250
			);
			console.log('leavingvideo: playing 33 s, then ← Videos');
			await tab.evaluate(`
				const video = document.querySelector('video');
				video.muted = true;
				await video.play();
				window.playSince = Date.now();
				return true;
			`);
			await until(
				'33 s of playing',
				() => tab.evaluate('return Date.now()-window.playSince >= 33000'),
				45000,
				500
			);
			await tab.evaluate(`document.querySelector('a.back').click()`);
			await until('sheet on leaving', sheet);
			const questions = await tab.evaluate(
				`return document.querySelector('.leave-sheet').innerText`
			);
			if (!questions.includes('How did you watch this?'))
				throw new Error('The sheet does not ask how the video was watched');
			const paused = await tab.evaluate(`return document.querySelector('video').paused`);
			const shot = await tab.send('Page.captureScreenshot', { format: 'png' });
			writeFileSync('/tmp/reader-leaving-video.png', Buffer.from(shot.data, 'base64'));
			const width = await tab.evaluate(
				'return {body:document.documentElement.scrollWidth,viewport:innerWidth}'
			);
			await choose('Just watched it');
			await until('answer saved', () =>
				tab.evaluate(
					`return document.querySelector('.leave-sheet button[aria-pressed="true"]')?.textContent.trim()==='Just watched it'`
				)
			);
			await tab.evaluate(
				`[...document.querySelectorAll('.leave-sheet button')].find(b=>b.textContent.trim()==='Done').click()`
			);
			await until(
				'arrived at the library',
				async () => (await path()).endsWith('/language-reader/') && !(await sheet())
			);
			await openSessions(tab);
			await until('the answer under Sessions', () =>
				tab.evaluate(
					`const card=document.querySelector('.session-card'); card.open=true; return [...card.querySelectorAll('button[aria-pressed="true"]')].map(b=>b.textContent.trim()).join()==='Just watched it'`
				)
			);
			return { pass: paused && width.body <= width.viewport, paused, width };
		} catch (error) {
			return {
				pass: false,
				error: error.message,
				path: await path().catch(() => '?'),
				page: await tab.evaluate('return document.body.innerText.slice(0, 600)')
			};
		} finally {
			await tab.close();
		}
	},
	async study() {
		const { writeFileSync } = await import('node:fs');
		const tab = await openTab('about:blank');
		try {
			await tab.send('Emulation.setDeviceMetricsOverride', {
				width: 390,
				height: 844,
				deviceScaleFactor: 1,
				mobile: true
			});
			await tab.goto('/add');
			await until('paste field', () => tab.evaluate('return !!document.querySelector("textarea")'));
			await tab.evaluate(
				`const area=document.querySelector('textarea');area.value='我们学习中文。今天有一点进步，明天继续。';area.dispatchEvent(new Event('input',{bubbles:true}));`
			);
			await until('save enabled', () => tab.evaluate(`return ${SAVE_BUTTON}?.disabled===false`));
			await tab.evaluate(`${SAVE_BUTTON}.click()`);
			const link = await until('saved text', () => tab.evaluate(`return ${READ_LINK}`));
			await tab.goto(link.replace(BASE, ''));
			await until('reading text', () =>
				tab.evaluate(`${PLAY} return !!document.querySelector('.reading button.token')`)
			);
			await tab.evaluate(
				`document.querySelector('.reading').scrollIntoView({block:'center'});window.studyStarted=Date.now();`
			);
			console.log('study: measuring one short visible reading session in disposable data');
			await until(
				'one minute of reading',
				() => tab.evaluate('return Date.now()-window.studyStarted >= 65000'),
				75000,
				500
			);
			// Finish asks the questions in a sheet, then goes to Texts (2026-10-18).
			if ((await finishSession(tab)) !== 'sheet') throw new Error('Finish did not ask');
			await tab.evaluate(
				`[...document.querySelectorAll('.leave-sheet .answer-options button')].find(b=>b.textContent.includes('every unknown')).click()`
			);
			await until('answer saved in the sheet', () =>
				tab.evaluate(
					`return document.querySelector('.leave-sheet').innerText.includes('Current answer: Studied')`
				)
			);
			await tab.evaluate(
				`[...document.querySelectorAll('.leave-sheet button')].find(b=>b.textContent.trim()==='Done').click()`
			);
			await until('arrived at Texts', () =>
				tab.evaluate(
					`return location.pathname.endsWith('/texts') && !document.querySelector('.leave-sheet')`
				)
			);
			await tab.goto('/progress');
			await until('week on Progress', () =>
				tab.evaluate(`return !!document.querySelector('.week-days')`)
			);
			const complete = await tab.evaluate(
				`return document.querySelectorAll('.week-days .complete').length`
			);
			if (complete !== 1) throw new Error(`Expected one study day, got ${complete}`);
			const streak = await tab.evaluate(`return document.querySelector('.streak')?.textContent`);
			if (!/^\s*1\s+study day in your streak\s*$/.test(streak ?? ''))
				throw new Error(`Expected a one-day streak, got ${JSON.stringify(streak)}`);
			const sessionsOnProgress = await tab.evaluate(
				`return !!document.querySelector('.session-card') || document.body.innerText.includes('Your sessions')`
			);
			if (sessionsOnProgress) throw new Error('Sessions are still on Progress');
			await openSessions(tab);
			await until('feedback under Sessions', () =>
				tab.evaluate(`return document.body.textContent.includes('Current answer: Studied')`)
			);
			await tab.evaluate(
				`document.querySelector('.session-card').open=true;[...document.querySelectorAll('.answer-options button')].find(b=>b.textContent.trim().startsWith('Just')).click()`
			);
			await until('corrected answer', () =>
				tab.evaluate(`return document.body.innerText.includes('Current answer: Just')`)
			);
			await tab.goto('/progress');
			await until('week on Progress', () =>
				tab.evaluate(`return !!document.querySelector('.week-days')`)
			);
			for (const theme of ['light', 'dark']) {
				await tab.send('Emulation.setEmulatedMedia', {
					features: [{ name: 'prefers-color-scheme', value: theme }]
				});
				await tab.evaluate('window.scrollTo(0,0)');
				const shot = await tab.send('Page.captureScreenshot', {
					format: 'png',
					captureBeyondViewport: true
				});
				writeFileSync(`/tmp/reader-progress-${theme}.png`, Buffer.from(shot.data, 'base64'));
			}
			await tab.goto('/');
			await until('continue card', () =>
				tab.evaluate(`return !!document.querySelector('.continue-card')`)
			);
			// The library no longer points at sessions waiting for feedback.
			const feedbackNotice = await tab.evaluate(
				`return document.body.innerText.includes('feedback waiting')`
			);
			if (feedbackNotice) throw new Error('The library still shows the feedback notice');
			await tab.send('Emulation.setEmulatedMedia', {
				features: [{ name: 'prefers-color-scheme', value: 'light' }]
			});
			const shot = await tab.send('Page.captureScreenshot', {
				format: 'png',
				captureBeyondViewport: true
			});
			writeFileSync('/tmp/reader-library-light.png', Buffer.from(shot.data, 'base64'));
			const libraryWidth = await tab.evaluate(
				'return {body:document.documentElement.scrollWidth,viewport:innerWidth}'
			);
			// The pasted text's shares and word counts (due words, new words that recur).
			await tab.goto('/texts');
			await until('text counts', () =>
				tab.evaluate(`return !!document.querySelector('.library .meta.counts')`)
			);
			const counts = await tab.evaluate(
				`return document.querySelector('.library .meta.counts').textContent.replace(/\\s+/g, ' ').trim()`
			);
			const textsShot = await tab.send('Page.captureScreenshot', { format: 'png' });
			writeFileSync('/tmp/reader-texts-light.png', Buffer.from(textsShot.data, 'base64'));
			const width = await tab.evaluate(
				'return {body:document.documentElement.scrollWidth,viewport:innerWidth}'
			);
			return {
				pass: width.body <= width.viewport && libraryWidth.body <= libraryWidth.viewport,
				completedDays: complete,
				feedback: 'corrected after reload',
				counts,
				width,
				libraryWidth
			};
		} catch (error) {
			return {
				pass: false,
				error: error.message,
				page: await tab.evaluate('return document.body.innerText')
			};
		} finally {
			await tab.close();
		}
	},
	async tuning() {
		const tab = await openTab('about:blank');
		try {
			await tab.goto('/diagnostics');
			await until('learning data link', () =>
				tab.evaluate(
					`return [...document.querySelectorAll('a')].some(a => a.textContent === 'Learning data')`
				)
			);
			await tab.evaluate(
				`[...document.querySelectorAll('a')].find(a => a.textContent === 'Learning data').click()`
			);
			await until('empty learning report', () =>
				tab.evaluate(`return document.body.innerText.includes('0 delayed recall observations')`)
			);
			// Observe the actual download payload; no personal data enters this disposable browser.
			await tab.evaluate(`
				const original = URL.createObjectURL;
				URL.createObjectURL = function(blob) {
					window.tuningExport = blob.text();
					return original.call(URL, blob);
				};
				[...document.querySelectorAll('button')].find(b => b.textContent === 'Export learning data').click();
			`);
			const data = await tab.evaluate('return JSON.parse(await window.tuningExport)');
			const pass =
				data.format === 2 &&
				data.rule === 'evidence-4' &&
				data.scheduler === 'ts-fsrs@5.4.2' &&
				data.words.length === 0;
			return {
				pass,
				exportedWords: data.words.length,
				scheduler: data.scheduler,
				format: data.format,
				rule: data.rule
			};
		} catch (error) {
			return {
				pass: false,
				error: error.message,
				page: await tab.evaluate('return document.body.innerText')
			};
		} finally {
			await tab.close();
		}
	},
	// More → Troubleshooting → Report: without a token Send is refused; with a deliberately invalid
	// one the real request reaches api.github.com through cross-origin isolation and comes back 401,
	// shown as such. No issue can be created. 390px screenshot in /tmp/reader-report.png.
	async report() {
		const { writeFileSync } = await import('node:fs');
		const tab = await openTab('about:blank');
		const REPORT = `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Report a problem or idea')`;
		const DIALOG = `document.querySelector('dialog.report')`;
		const type = (selector, value) =>
			`const el = ${selector}; el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true }));`;
		try {
			await tab.send('Emulation.setDeviceMetricsOverride', {
				width: 390,
				height: 844,
				deviceScaleFactor: 1,
				mobile: true
			});
			await tab.goto('/diagnostics');
			await until('report button', () => tab.evaluate(`return !!${REPORT}`));
			await tab.evaluate(
				`document.querySelectorAll('details.group').forEach(g => g.open = g.innerText.includes('Troubleshooting'))`
			);
			await tab.evaluate(`${REPORT}.click()`);
			const withoutToken = await until('dialog without a token', () =>
				tab.evaluate(
					`const d = ${DIALOG}; return d.open && d.innerText.includes('No GitHub token') && { sendDisabled: d.querySelector('button[type=submit]').disabled }`
				)
			);
			await tab.evaluate(`${DIALOG}.close()`);

			await tab.evaluate(
				`${type(`document.querySelector('input[aria-label="GitHub token"]')`, 'github_pat_invalid_for_verification')}`
			);
			await tab.evaluate(
				`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Keep').click()`
			);
			await tab.evaluate(`${REPORT}.click()`);
			const preview = await until('gathered state', () =>
				tab.evaluate(
					`const d = ${DIALOG}; return d.querySelectorAll('details').length >= 2 && [...d.querySelectorAll('pre')].map(p => p.textContent).join('\\n')`
				)
			);
			await tab.evaluate(
				`${type(`${DIALOG}.querySelector('form > label input')`, 'Verification report')}`
			);
			await tab.evaluate(`${DIALOG}.querySelector('button[type=submit]').click()`);
			const problem = await until(
				'GitHub to answer',
				() => tab.evaluate(`return ${DIALOG}.querySelector('[role=alert]')?.textContent`),
				30000
			);
			const shot = await tab.send('Page.captureScreenshot', { format: 'png' });
			writeFileSync('/tmp/reader-report.png', Buffer.from(shot.data, 'base64'));
			const width = await tab.evaluate(
				`const r = ${DIALOG}.getBoundingClientRect(); return { left: r.left, right: r.right, viewport: innerWidth }`
			);

			// From the reader: the screen says which document and where, never what it says.
			await tab.goto('/add');
			await until('textarea', () => tab.evaluate('return !!document.querySelector("textarea")'));
			await tab.evaluate(
				`${type(`document.querySelector('textarea')`, '我在中国学习中文。他骑自行车去上班。')}`
			);
			await until('save enabled', () => tab.evaluate(`return ${SAVE_BUTTON}?.disabled === false;`));
			await tab.evaluate(`${SAVE_BUTTON}.click()`);
			const link = await until('document listed', () =>
				tab.evaluate(`return ${READ_LINK} ?? null;`)
			);
			await tab.send('Page.navigate', { url: `${appOrigin}${link}` });
			await until('reader rendered', () =>
				tab.evaluate('return document.querySelectorAll(".reading button.token").length > 0')
			);
			await tab.evaluate(`${REPORT}.click()`);
			const reader = await until('reader state', () =>
				tab.evaluate(
					`const d = ${DIALOG}; return d.querySelectorAll('details').length >= 2 && [...d.querySelectorAll('pre')].map(p => p.textContent).join('\\n')`
				)
			);
			const readerScreen = reader.slice(reader.indexOf('Route:'));
			return {
				pass:
					/Document: \d+\nKind: text\nWords: \d+\nScrolled: \d+ px/.test(readerScreen) &&
					!/[一-鿿]/.test(reader) &&
					withoutToken.sendDisabled &&
					preview.includes('Build:') &&
					preview.includes('Route: /language-reader/diagnostics') &&
					preview.includes('Storage: holding') &&
					problem.includes('did not accept the token') &&
					width.left >= 0 &&
					width.right <= width.viewport,
				withoutToken,
				problem,
				width,
				readerScreen: readerScreen.slice(0, 300),
				preview: preview.slice(0, 1500)
			};
		} catch (error) {
			return {
				pass: false,
				error: error.message,
				page: await tab.evaluate('return document.body.innerText')
			};
		} finally {
			await tab.close();
		}
	},
	// Reporting while a video plays: the button can be hit in the list (not on the stage), opening
	// it pauses the video and saves the session first, so the report has the position and every
	// event up to it, timed from the first. Needs make-fixtures.sh's 45 s clip on port 18765 and a
	// verification-mode build.
	async reportvideo() {
		const tab = await openTab('about:blank');
		const REPORT = `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Report a problem or idea')`;
		const DIALOG = `document.querySelector('dialog.report')`;
		const reachable = `const b = ${REPORT}; if (!b) return 'absent'; b.scrollIntoView({ block: 'center' });
			const r = b.getBoundingClientRect(); if (!r.width) return 'not rendered';
			const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
			return hit === b || b.contains(hit) ? 'reachable' : 'covered by ' + (hit ? hit.tagName + '.' + hit.className : 'nothing');`;
		try {
			await tab.send('Emulation.setDeviceMetricsOverride', {
				width: 390,
				height: 844,
				deviceScaleFactor: 1,
				mobile: true
			});
			await importFromTermux(tab, 'Test clip, 45 s');
			await until(
				'the player',
				() =>
					tab.evaluate(
						`${PLAY} const v = document.querySelector('video'); if (!location.pathname.includes('/read/') || !v || v.readyState < 1) return null; v.muted = true; v.play(); window.playSince = Date.now(); return true;`
					),
				30000,
				250
			);
			await until(
				'12 s of playing',
				() => tab.evaluate(`return Date.now() - window.playSince >= 12000`),
				20000,
				250
			);
			const onStage = await tab.evaluate(reachable);
			await tab.evaluate(`document.querySelector('button[aria-label="All lines"]').click()`);
			const inList = await until('the list', () =>
				tab.evaluate(
					`return document.querySelector('.media.stage') ? null : (() => { ${reachable} })()`
				)
			);
			const before = await tab.evaluate(
				`const v = document.querySelector('video'); return { at: v.currentTime, paused: v.paused }`
			);
			await tab.evaluate(`${REPORT}.click()`);
			const sections = await until('gathered state', () =>
				tab.evaluate(
					`const d = ${DIALOG}; return d.open && d.querySelectorAll('pre').length >= 3 && [...d.querySelectorAll('pre')].map(p => p.textContent)`
				)
			);
			const openedAt = Date.now();
			await until('3 s with the dialog open', async () => Date.now() - openedAt >= 3000, 5000, 250);
			const after = await tab.evaluate(
				`const v = document.querySelector('video'); return { at: v.currentTime, paused: v.paused }`
			);
			const all = sections.join('\n');
			const session = sections.find((s) => /^media, started /.test(s)) ?? '';
			const startedAt = Date.parse(session.match(/started (\S+),/)?.[1] ?? '');
			// ☰ recorded a setting just before Report: only a save on opening puts it in the report.
			const settings = session.split('\n').filter((line) => line.endsWith(' · setting')).length;
			return {
				pass:
					inList === 'reachable' &&
					/Kind: video or audio\n/.test(all) &&
					/Position: \d+\.\d s at 1×/.test(all) &&
					Date.now() - startedAt < 60_000 &&
					after.paused &&
					settings === 3 &&
					session.split('\n')[1]?.startsWith('+0.0 s') &&
					!session.includes('+-'),
				settings,
				onStage,
				inList,
				before,
				after,
				screen: sections.find((s) => s.startsWith('Route:')),
				session
			};
		} catch (error) {
			return {
				pass: false,
				error: error.message,
				page: await tab.evaluate('return document.body.innerText')
			};
		} finally {
			await tab.close();
		}
	},
	// English for each line arrives from Termux and is revealed on tap. Plumbing only: run
	// translate.py with TRANSLATE_STUB=1 on the fixture-media job (make-fixtures.sh), so each line
	// reads "EN: <the Chinese>", and the reader service on 127.0.0.1:8765.
	async translate() {
		const tab = await openTab('about:blank');
		try {
			await importFromTermux(tab, 'Test clip, 45 s');
			await tab.evaluate(ALL_LINES);
			await until(
				'the document to open',
				() => tab.evaluate(`${PLAY} return document.querySelector('.lines p') ? true : null;`),
				30000
			);
			const buttons = await until(
				'English to arrive',
				() => tab.evaluate(`return document.querySelectorAll('.lines .reveal').length || null;`),
				30000,
				500
			);
			const hiddenAtFirst = await tab.evaluate(
				`return document.querySelectorAll('.lines .english').length;`
			);
			await tab.evaluate(`document.querySelector('.lines .reveal').click(); return true;`);
			// Every line offers English from the start now (quick English, ADR-0023), so the button
			// is no sign Termux's has arrived: wait for Termux's own text, which replaces the quick one.
			const shown = await until(
				'Termux’s English to show on tap',
				() =>
					tab.evaluate(`
						const line = document.querySelector('.lines p');
						const english = line.querySelector('.english')?.textContent;
						return english?.startsWith('EN: ') ? { chinese: line.querySelector('.token')?.textContent, english } : null;
					`),
				30000,
				500
			).catch(async (error) => ({
				error: error.message,
				pressed: await tab.evaluate(
					`return document.querySelector('.lines .reveal').getAttribute('aria-pressed');`
				)
			}));
			return {
				pass: hiddenAtFirst === 0 && buttons > 10 && /^EN: /.test(shown.english ?? ''),
				buttons,
				hiddenAtFirst,
				...shown
			};
		} finally {
			await tab.close();
		}
	},

	// Anki words (spec 006), plumbing only: the Diagnostics picker takes the fixture export, the
	// preview counts it, Import applies it, and a word in the fixture video shows its Anki level.
	async anki() {
		const { resolve: absolute } = await import('node:path');
		const tab = await openTab('about:blank');
		try {
			await importFromTermux(tab, 'Test clip, 45 s');
			await tab.evaluate(ALL_LINES);
			const video = await until(
				'the video document',
				() =>
					tab.evaluate(
						`${PLAY} return location.pathname.includes('/read/') ? location.pathname : null;`
					),
				30000
			);
			await tab.goto('/diagnostics');
			await until('the Anki picker', () =>
				tab.evaluate(`return !!document.querySelector('input[aria-label="Anki export"]');`)
			);
			const { root } = await tab.send('DOM.getDocument');
			const { nodeId } = await tab.send('DOM.querySelector', {
				nodeId: root.nodeId,
				selector: 'input[aria-label="Anki export"]'
			});
			await tab.send('DOM.setFileInputFiles', {
				nodeId,
				files: [absolute('tests/fixtures/anki/anki-words.json')]
			});
			const preview = await until(
				'the preview',
				() =>
					tab.evaluate(
						`return [...document.querySelectorAll('dd p')].find((p) => p.textContent.includes('This sets'))?.textContent.replace(/\\s+/g, ' ') ?? null;`
					),
				30000
			).catch(async (error) => {
				const note = await tab.evaluate(
					`return { note: document.querySelector('[role=status]')?.textContent ?? null, files: document.querySelector('input[aria-label="Anki export"]').files.length };`
				);
				throw new Error(`${error.message}; ${JSON.stringify(note)}`);
			});
			await tab.evaluate(
				`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Import').click(); return true;`
			);
			const done = await until(
				'the import to finish',
				() =>
					tab.evaluate(
						`return [...document.querySelectorAll('[role=status]')].map((n) => n.textContent).find((t) => t.startsWith('Imported')) ?? null;`
					),
				30000
			).catch(async (error) => {
				const notes = await tab.evaluate(
					`return [...document.querySelectorAll('[role=status], [role=alert], .notices *')].map((n) => n.textContent.trim().slice(0, 120)).filter(Boolean);`
				);
				throw new Error(`${error.message}; ${JSON.stringify(notes)}`);
			});
			await tab.goto(video.replace(BASE, ''));
			// Spec 007: a word with a memory, an imported Anki word included, is coloured by its recall
			// band rather than by its Anki level. A token's text includes its pinyin (<rt>).
			const plain = `const plain = (t) => { const c = t.cloneNode(true); c.querySelectorAll('rt').forEach((r) => r.remove()); return c.textContent; };`;
			const shaded = await until(
				'关税 coloured by recall',
				() =>
					tab.evaluate(
						`${plain} return [...document.querySelectorAll('.lines .token')].filter((t) => plain(t) === '关税').map((t) => t.className).find((c) => /recall-[1-4]/.test(c)) ?? null;`
					),
				15000,
				250
			).catch(async (error) => {
				const seen = await tab.evaluate(
					`${plain} return { at: location.pathname, tokens: document.querySelectorAll('.token').length, 关税: [...document.querySelectorAll('.token')].filter((t) => plain(t) === '关税').map((t) => t.className) };`
				);
				throw new Error(`${error.message}; ${JSON.stringify(seen)}`);
			});
			return {
				pass:
					/This sets 5 words/.test(preview) &&
					/5 words set/.test(done) &&
					/recall-[1-4]/.test(shaded),
				preview,
				done,
				shaded
			};
		} finally {
			await tab.close();
		}
	},

	// The Language Reactor layout: on a phone-sized screen the video fills it, with the current line
	// on it and its English hidden until EN is tapped (blurred until 2026-11-15). Saves
	// stage-hidden.png, stage-shown.png and stage-landscape.png in the working directory, because a
	// layout is checked by looking at it.
	async stage() {
		const { writeFileSync } = await import('node:fs');
		const tab = await openTab('about:blank');
		const shot = async (name) => {
			const { data } = await tab.send('Page.captureScreenshot', { format: 'png' });
			writeFileSync(name, Buffer.from(data, 'base64'));
		};
		try {
			await tab.send('Emulation.setDeviceMetricsOverride', {
				width: 412,
				height: 915,
				deviceScaleFactor: 2,
				mobile: true
			});
			await importFromTermux(tab, 'Test clip, 45 s');
			await until(
				'the video to be playable',
				() =>
					tab.evaluate(`${PLAY} return document.querySelector('video')?.readyState >= 2 || null;`),
				30000,
				250
			);
			await tab.evaluate(`
				const video = document.querySelector('video');
				video.muted = true;
				video.currentTime = 5;
				await video.play();
				await new Promise((r) => setTimeout(r, 700));
				video.pause();
				return true;
			`);
			const before = await until(
				'the current line on the video',
				() =>
					tab.evaluate(`
						const line = document.querySelector('.media.stage .subtitles .chinese');
						return line ? { chinese: line.textContent, hidden: !document.querySelector('.media.stage .english-line'), listHidden: !document.querySelector('.lines') } : null;
					`),
				10000,
				250
			);
			await shot('stage-hidden.png');
			await tab.evaluate(
				`document.querySelector('button[aria-label="Show this line\\'s English"]').click(); return true;`
			);
			await new Promise((r) => setTimeout(r, 400));
			const after = await tab.evaluate(
				`return !!document.querySelector('.media.stage .english-line');`
			);
			await shot('stage-shown.png');
			await tab.send('Emulation.setDeviceMetricsOverride', {
				width: 915,
				height: 412,
				deviceScaleFactor: 2,
				mobile: true
			});
			await new Promise((r) => setTimeout(r, 400));
			await shot('stage-landscape.png');
			return {
				pass: before.hidden && before.listHidden && after,
				...before,
				shownOnTap: after
			};
		} finally {
			await tab.close();
		}
	},

	// ◀ goes to the line before and ↻ replays this one, a quick second ↻ too (2026-10-04); a video
	// session's "watched or listened" and "attentive" answers save and survive a reload.
	async listened() {
		const { writeFileSync } = await import('node:fs');
		const tab = await openTab('about:blank');
		try {
			await tab.send('Emulation.setDeviceMetricsOverride', {
				width: 390,
				height: 844,
				deviceScaleFactor: 1,
				mobile: true
			});
			await importFromTermux(tab, 'Test clip, 45 s');
			await until(
				'the video to be playable',
				() =>
					tab.evaluate(`${PLAY} return document.querySelector('video')?.readyState >= 2 || null;`),
				30000,
				250
			);
			const at = () =>
				tab.evaluate(`
					const video = document.querySelector('video');
					return { time: video.currentTime, line: document.querySelector('.media.stage .subtitles .chinese')?.textContent ?? null };
				`);
			const press = (label) =>
				tab.evaluate(`
					document.querySelector('button[aria-label="${label}"]').click();
					await new Promise((r) => setTimeout(r, 300));
					document.querySelector('video').pause();
					await new Promise((r) => setTimeout(r, 200));
					return true;
				`);
			await tab.evaluate(`
				const video = document.querySelector('video');
				video.muted = true;
				video.currentTime = 16;
				await video.play();
				await new Promise((r) => setTimeout(r, 700));
				video.pause();
				await new Promise((r) => setTimeout(r, 200));
				return true;
			`);
			const start = await at();
			await press('Previous line');
			const back = await at();
			await tab.evaluate(`
				const video = document.querySelector('video');
				await video.play();
				await new Promise((r) => setTimeout(r, 1200));
				video.pause();
				return true;
			`);
			const played = await at();
			await press('Replay this line');
			const replayed = await at();
			await press('Replay this line');
			const again = await at();
			await tab.evaluate(
				`document.querySelector('button[aria-label="Show this line\\'s English"]').click(); return true;`
			);
			// Progress lists a session only after 10 s of playing (#32).
			await tab.evaluate(`
				const video = document.querySelector('video');
				const from = video.currentTime;
				await video.play();
				await new Promise((r) => { const t = setInterval(() => { if (video.currentTime >= from + 11) { clearInterval(t); r(); } }, 100); });
				video.pause();
				return true;
			`);
			const buttons =
				back.line !== start.line &&
				back.time < start.time &&
				replayed.line === played.line &&
				replayed.time < played.time &&
				again.line === replayed.line;
			// Finish asks in the leaving sheet after 10 s of playing (2026-10-18).
			if ((await finishSession(tab)) !== 'sheet') throw new Error('Finish did not ask');
			let within = '.leave-sheet';
			const choose = (text, question) =>
				tab.evaluate(
					`const q=[...document.querySelectorAll('${within} .question')].find(p=>p.textContent.includes(${JSON.stringify(question)}));[...q.nextElementSibling.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(text)}).click(); return true;`
				);
			const pressed = () =>
				tab.evaluate(
					`return [...document.querySelectorAll('${within} .answer-options button[aria-pressed="true"]')].map(b=>b.textContent.trim()).sort().join(',')`
				);
			await choose('Just watched it', 'How did you watch');
			await until('answer saved', async () =>
				(await pressed()) === 'Just watched it' ? true : null
			);
			await tab.evaluate(
				`[...document.querySelectorAll('.leave-sheet button')].find(b=>b.textContent.trim()==='Done').click()`
			);
			await until('left for the library', () =>
				tab.evaluate(`return location.pathname.endsWith('/language-reader/')`)
			);
			await openSessions(tab);
			within = '.session-card';
			await until('answers survived', async () => {
				await tab.evaluate(`document.querySelector('.session-card').open=true; return true;`);
				return (await pressed()) === 'Just watched it' ? true : null;
			});
			// A zone where it is now about 2 AM: the day-end setting must move "today" back a day.
			const offset = ((((2 - new Date().getUTCHours()) % 24) + 36) % 24) - 12;
			await tab.send('Emulation.setTimezoneOverride', {
				timezoneId: offset === 0 ? 'Etc/GMT' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`
			});
			const today = () =>
				until('the week', () =>
					tab.evaluate(
						`return document.querySelector('.week-days .today')?.getAttribute('aria-label')?.split(',')[0] ? { day: document.querySelector('.week-days .today').getAttribute('aria-label').split(':')[0], hour: document.querySelector('.day-end select')?.value } : null`
					)
				);
			await tab.goto('/progress');
			const byFour = await today();
			await tab.evaluate(
				`const s=document.querySelector('.day-end select'); s.value='0'; s.dispatchEvent(new Event('change',{bubbles:true})); return true;`
			);
			const byMidnight = await until('today to move', async () => {
				const now = await today();
				return now.day !== byFour.day ? now : null;
			});
			await tab.goto('/progress');
			const kept = await today();
			const dayEnd = byFour.hour === '4' && kept.hour === '0' && kept.day === byMidnight.day;
			const shot = await tab.send('Page.captureScreenshot', {
				format: 'png',
				captureBeyondViewport: true
			});
			writeFileSync('/tmp/reader-listened.png', Buffer.from(shot.data, 'base64'));
			await tab.goto('/diagnostics');
			const recorded = await until('the session on Diagnostics', () =>
				tab.evaluate(`
					const sitting = document.querySelector('.sitting');
					if (!sitting) return null;
					return [...sitting.querySelectorAll('.encounters li')].map((li) => li.textContent.replace(/\\s+/g, ' ').trim());
				`)
			);
			const english =
				/^setting.*"name":"stage","value":true/.test(recorded[0]) &&
				/^setting.*"name":"blurEnglish","value":true/.test(recorded[1]) &&
				recorded.some((line) => line.startsWith('translation'));
			const width = await tab.evaluate(
				'return {body:document.documentElement.scrollWidth,viewport:innerWidth}'
			);
			return {
				pass: buttons && dayEnd && english && width.body <= width.viewport,
				recorded: recorded.slice(0, 4),
				byFour,
				byMidnight,
				kept,
				start,
				back,
				played,
				replayed,
				again,
				width
			};
		} catch (error) {
			return {
				pass: false,
				error: error.message,
				page: await tab.evaluate('return document.body.innerText')
			};
		} finally {
			await tab.close();
		}
	},

	// Spec 013 Story 4: the fit runs in its own worker in the built app and reports back; Cancel stops
	// it. On a fresh profile the history is empty, so the verdict must be "too little data".
	async fithere() {
		const tab = await openTab('about:blank');
		try {
			await tab.goto('/cards/tuning');
			const press = (label) =>
				tab.evaluate(
					`const b = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled); if (!b) return null; b.click(); return true;`
				);
			await until('Fit on this device', () => press('Fit on this device'));
			const finished = await until(
				'the fit to finish',
				() =>
					tab.evaluate(
						`const t = document.body.innerText; return t.includes('Fitted here in') && t.includes('too little data while reading') && [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Apply anyway') || null;`
					),
				60000,
				250
			);
			await until('Fit on this device again', () => press('Fit on this device'));
			await until('Cancel', () => press('Cancel'));
			const cancelled = await until('the cancellation', () =>
				tab.evaluate(
					`return document.body.innerText.includes('Cancelled.') && [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Fit on this device') || null;`
				)
			);
			return { pass: Boolean(finished && cancelled), finished, cancelled };
		} catch (error) {
			return {
				pass: false,
				error: error.message,
				page: await tab.evaluate('return document.body.innerText')
			};
		} finally {
			await tab.close();
		}
	},

	// Spec 013 Story 3: a set that did not predict better shows why and is offered as Apply anyway;
	// an applicable one is applied, listed, and returned
	// from. Uses the fixture sets next to this file, fitted against a fresh profile's defaults.
	async parameters() {
		const { readFileSync } = await import('node:fs');
		const fixture = (name) => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');
		const tab = await openTab('about:blank');
		try {
			await tab.goto('/cards/tuning');
			// The fixtures were fitted against a fresh profile's defaults, whose id changes with the
			// model (fit-2 since issue #6); compare them with whatever set is in force here.
			const inForce = await until('the set in force', () =>
				tab.evaluate(
					`return document.body.innerText.match(/In force: your Anki weights[^(]*\\((\\w{8})\\)/)?.[1] ?? null;`
				)
			);
			const against = (text) => JSON.stringify({ ...JSON.parse(text), comparedWith: inForce });
			const choose = (text) =>
				tab.evaluate(`
					const input = document.querySelector('input[aria-label="Fitted set"]');
					if (!input) return null;
					const transfer = new DataTransfer();
					transfer.items.add(new File([${JSON.stringify(text)}], 'set.json'));
					input.files = transfer.files;
					input.dispatchEvent(new Event('change', { bubbles: true }));
					return true;
				`);
			await until('the import field', () => choose(against(fixture('fitted-set-refused.json'))));
			const refused = await until('the verdict with Apply anyway', () =>
				tab.evaluate(
					`const labels = [...document.querySelectorAll('button')].map((b) => b.textContent.trim()); return document.body.innerText.includes(': did not predict better') && labels.includes('Apply anyway') && !labels.includes('Apply this set') || null;`
				)
			);
			await choose(against(fixture('fitted-set.json')));
			await until('Apply offered', () =>
				tab.evaluate(
					`const b = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Apply this set'); if (!b) return null; b.click(); return true;`
				)
			);
			const applied = await until('the fitted set in force', () =>
				tab.evaluate(
					`const t = document.body.innerText; return (t.includes('In force: a fitted set') && t.includes('Applied. Memory updated:')) || null;`
				)
			);
			await tab.evaluate(
				`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Return to your Anki weights').click(); return true;`
			);
			const returned = await until('the Anki weights in force again', () =>
				tab.evaluate(
					`return (document.body.innerText.includes("In force: your Anki weights") && document.body.innerText.includes('Returned to your Anki weights. Memory updated:') && document.querySelectorAll('section[aria-label="Parameters in force"] li').length === 2) || null;`
				)
			);
			return { pass: Boolean(refused && applied && returned), refused, applied, returned };
		} catch (error) {
			return {
				pass: false,
				error: error.message,
				page: await tab.evaluate('return document.body.innerText')
			};
		} finally {
			await tab.close();
		}
	},

	// A share shows up while it is still downloading, and a tap on it opens it once it is done.
	// DOWNLOADS is the served fixtures' downloads folder (make-fixtures.sh); this adds a job there
	// with only a progress file, then gives it fixture-media's finished bundle.
	async downloading() {
		const { cpSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
		const downloads = process.env.DOWNLOADS;
		if (!downloads) throw new Error('set DOWNLOADS to the served downloads folder');
		const job = `${downloads}/99999999-downloading`;
		rmSync(job, { recursive: true, force: true });
		mkdirSync(job);
		writeFileSync(
			`${job}/progress.json`,
			JSON.stringify({
				stage: 'downloading',
				title: 'Still downloading',
				part: 'video',
				percent: 40
			})
		);
		const tab = await openTab(`${appOrigin}${BASE}/`);
		try {
			const bar = await until(
				'the download with its bar',
				() =>
					tab.evaluate(`
						const item = [...document.querySelectorAll('.fresh li')].find((li) => li.textContent.includes('Still downloading'));
						const bar = item?.querySelector('progress');
						return bar ? { value: bar.value, label: item.querySelector('.progress-bar span')?.textContent } : null;
					`),
				20000,
				250
			);
			await tab.evaluate(`
				[...document.querySelectorAll('.fresh li')].find((li) => li.textContent.includes('Still downloading')).querySelector('button').click();
				return true;
			`);
			const waiting = await tab.evaluate(
				`return [...document.querySelectorAll('.fresh li button')].some((b) => b.textContent.includes('Opens when ready'));`
			);
			for (const file of ['bundle.tar', 'meta.json'])
				cpSync(`${downloads}/fixture-media/${file}`, `${job}/${file}`);
			rmSync(`${job}/progress.json`);
			const opened = await until(
				'the video to open by itself',
				() =>
					tab.evaluate(
						`${PLAY} return location.pathname.includes('/read/') ? location.pathname : null;`
					),
				20000,
				250
			);
			return { pass: bar.value === 0.4 && waiting && !!opened, bar, waiting, opened };
		} finally {
			await tab.close();
			rmSync(job, { recursive: true, force: true });
		}
	},

	// A new version is offered: load the build being served, let its worker take control, then swap
	// in another build (UPDATE_TO, a second `npm run build` copied aside) and reload. The installed
	// app on the phone once showed no offer with a newer worker waiting.
	async update() {
		const { cpSync, readFileSync } = await import('node:fs');
		if (!process.env.UPDATE_TO) throw new Error('set UPDATE_TO to a second build directory');
		const tab = await openTab(`${appOrigin}${BASE}/`);
		try {
			await until(
				'the first worker to control the page',
				() => tab.evaluate(`return !!navigator.serviceWorker.controller;`),
				30000
			);
			const before = await tab.evaluate(
				`return (await (await fetch('${BASE}/_app/version.json', { cache: 'no-store' })).json()).version;`
			);
			cpSync(process.env.UPDATE_TO, 'build', { recursive: true });
			const to = JSON.parse(
				readFileSync(`${process.env.UPDATE_TO}/_app/version.json`, 'utf8')
			).version;
			await tab.evaluate(`location.reload(); return true;`);
			// Either outcome is right, depending on which build the reload got. An older page is offered
			// the new version; a page that is already the new build (an online start fetches it from the
			// network) has the waiting worker activated quietly, and nothing is left waiting.
			const outcome = await until(
				'an offer, or the waiting worker activated',
				() =>
					tab.evaluate(`
						if (document.body.innerText.includes('A new version is ready')) return 'offered';
						const r = await navigator.serviceWorker.getRegistration();
						const ask = (w) => new Promise((done) => { const c = new MessageChannel(); c.port1.onmessage = (e) => done(e.data); w.postMessage({ type: 'which-version' }, [c.port2]); setTimeout(() => done(null), 1000); });
						return !r.waiting && r.active && (await ask(r.active)) === '${to}' ? 'activated quietly' : null;
					`),
				30000,
				500
			);
			return { pass: !!outcome, outcome, before, to };
		} finally {
			await tab.close();
		}
	},

	// The installed app brought back from the background (issue #21): no page loads, so the browser
	// never looks for a new worker and only the app can ask. Swap in UPDATE_TO as `update` does, then
	// show the page again without reloading it: the old page must offer the new version.
	async resumed() {
		const { cpSync, readFileSync } = await import('node:fs');
		if (!process.env.UPDATE_TO) throw new Error('set UPDATE_TO to a second build directory');
		const tab = await openTab(`${appOrigin}${BASE}/`);
		try {
			await until(
				'the first worker to control the page',
				() => tab.evaluate(`return !!navigator.serviceWorker.controller;`),
				30000
			);
			cpSync(process.env.UPDATE_TO, 'build', { recursive: true });
			const to = JSON.parse(
				readFileSync(`${process.env.UPDATE_TO}/_app/version.json`, 'utf8')
			).version;
			await tab.evaluate(`document.dispatchEvent(new Event('visibilitychange')); return true;`);
			const offered = await until(
				'the offer, without a reload',
				() =>
					tab.evaluate(
						`return document.body.innerText.includes('A new version is ready') || null;`
					),
				30000,
				500
			).catch(() => false);
			return { pass: !!offered, to };
		} finally {
			await tab.close();
		}
	},

	// Quick English (ADR-0023): with no English from Termux at all, tapping a line's EN still shows
	// English, from opus-mt running in the browser. Serve a fixture-media job that has no
	// media.en.vtt (make-fixtures.sh, without running translate.py). The first run downloads the
	// model (~115 MB), so it is slow once.
	async quick() {
		const tab = await openTab('about:blank');
		try {
			await importFromTermux(tab, 'Test clip, 45 s');
			await tab.evaluate(ALL_LINES);
			await until(
				'the document to open',
				() =>
					tab.evaluate(`${PLAY} return document.querySelector('.lines .reveal') ? true : null;`),
				30000
			);
			const started = Date.now();
			await tab.evaluate(`document.querySelector('.lines .reveal').click(); return true;`);
			const shown = await until(
				'quick English on the first line',
				() =>
					tab.evaluate(`
						const english = document.querySelector('.lines p .english');
						return english && !english.classList.contains('pending')
							? { text: english.textContent, quick: english.classList.contains('quick') }
							: null;
					`),
				120000,
				1000
			).catch(async (error) => {
				// What Reader told the reader is the first thing to know when this times out.
				const status = await tab.evaluate(
					`return document.querySelector('.quick-status')?.textContent ?? 'no status line';`
				);
				const cached = await tab.evaluate(`
					const cache = await caches.open('language-reader-model-v1');
					return (await cache.keys()).map((r) => r.url.split('/').slice(-2).join('/'));
				`);
				throw new Error(
					`${error.message}; Reader said: ${status}; in the model cache: ${JSON.stringify(cached)}`
				);
			});
			const seconds = Math.round((Date.now() - started) / 1000);
			const later = await until(
				'more lines translated in the background',
				() =>
					tab.evaluate(`
						document.querySelector('.all-english input').click();
						const n = document.querySelectorAll('.lines .english.quick').length;
						return n >= 5 ? n : null;
					`),
				60000,
				1000
			);
			return {
				pass: shown.quick && /[a-z]/i.test(shown.text) && !/^EN: /.test(shown.text) && later >= 5,
				...shown,
				secondsToFirstLine: seconds,
				quickLinesAfter: later
			};
		} finally {
			await tab.close();
		}
	},

	// The word sheet fits a phone in full screen, which is landscape and about 384 px tall: its top
	// (the word and its meaning) was cut off. Screenshots go to sheet-*.png in the working directory.
	async sheet() {
		const tab = await openTab('about:blank');
		const { writeFileSync } = await import('node:fs');
		try {
			await tab.goto('/add');
			await until('the paste box', () =>
				tab.evaluate('return !!document.querySelector("textarea");')
			);
			await tab.evaluate(`
				const box = document.querySelector('textarea');
				box.value = '我们学习中文。你是哪国人？';
				box.dispatchEvent(new Event('input', { bubbles: true }));
				return true;`);
			await until('Save to be enabled', () =>
				tab.evaluate(`return ${SAVE_BUTTON} && !${SAVE_BUTTON}.disabled;`)
			);
			await tab.evaluate(`${SAVE_BUTTON}.click(); return true;`);
			const link = await until('the saved document', () => tab.evaluate(`return ${READ_LINK};`));
			await tab.evaluate(`location.href = ${JSON.stringify(link)}; return true;`);
			const result = {};
			for (const [name, width, height] of [
				['landscape', 853, 384],
				['portrait', 384, 853]
			]) {
				await tab.send('Emulation.setDeviceMetricsOverride', {
					width,
					height,
					deviceScaleFactor: 2.8,
					mobile: true
				});
				await until('a word', () =>
					tab.evaluate(
						`const b = document.querySelector('.reading button.token'); if (!b) return null; b.click(); return true;`
					)
				);
				const box = await until('the sheet with its meaning', () =>
					tab.evaluate(`
						const sheet = document.querySelector('.sheet');
						if (!sheet || /Looking up/.test(sheet.textContent)) return null;
						const word = sheet.querySelector('.word').getBoundingClientRect();
						return { top: sheet.getBoundingClientRect().top, height: sheet.getBoundingClientRect().height, wordTop: word.top, scroll: sheet.scrollHeight > sheet.clientHeight };`)
				);
				const shot = await tab.send('Page.captureScreenshot', { format: 'png' });
				writeFileSync(`/tmp/reader-sheet-${name}.png`, Buffer.from(shot.data, 'base64'));
				result[name] = box;
				await tab.evaluate(
					`document.querySelector('.sheet button[aria-label="Cancel"]').click(); return true;`
				);
				await until('the sheet to close', () =>
					tab.evaluate(`return !document.querySelector('.sheet') || null;`)
				);
			}
			return {
				pass: Object.values(result).every((box) => box.top >= 0 && box.wordTop >= 0),
				...result
			};
		} finally {
			await tab.close();
		}
	},

	// Correcting the segmentation (spec 004), plumbing only: join two words from the word sheet,
	// split them back, be refused across punctuation, then undo from More. Words are found by their
	// offsets, not their text, because each button also carries its pinyin.
	// How long a join takes on a long document (the fixture carries a 44 min video's subtitles,
	// 18,629 characters): the reader found corrections slow on such a document.
	async correctlong() {
		const tab = await openTab('about:blank');
		const count = `return document.querySelectorAll('.lines button.token').length;`;
		try {
			await importFromTermux(tab, 'Test clip, 45 s');
			await tab.evaluate(ALL_LINES);
			await until(
				'the long document',
				async () => ((await tab.evaluate(count)) > 1000 ? true : null),
				120000,
				250
			);
			// Let the page settle (quick English, the first memory read) before timing.
			await new Promise((resolve) => setTimeout(resolve, 5000));
			const before = await tab.evaluate(count);
			await tab.evaluate(
				`document.querySelectorAll('.lines button.token')[30].click(); return true;`
			);
			await until('the join button', () =>
				tab.evaluate(
					`const b = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? '').startsWith('Join with next')); if (!b || b.disabled) return null; b.click(); return true;`
				)
			);
			const t0 = Date.now();
			await until(
				'the joined word',
				async () => ((await tab.evaluate(count)) < before ? true : null),
				60000,
				20
			);
			const joinMs = Date.now() - t0;
			return { pass: true, joinMs, words: before };
		} finally {
			await tab.close();
		}
	},

	async corrections() {
		const tab = await openTab('about:blank');
		const spans = () =>
			tab.evaluate(
				`return [...document.querySelectorAll('.reading [data-start]')].map((b) => [+b.dataset.start, +b.dataset.end]);`
			);
		const tap = (start) =>
			until(`the word at ${start}`, () =>
				tab.evaluate(
					`const b = document.querySelector('.reading [data-start="${start}"]'); if (!b) return null; b.click(); return true;`
				)
			);
		const press = (label) =>
			until(`the ${label} button`, () =>
				tab.evaluate(
					`const b = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent.trim()).startsWith(${JSON.stringify(label)})); if (!b) return null; b.click(); return true;`
				)
			);
		try {
			await tab.send('Storage.clearDataForOrigin', { origin: appOrigin, storageTypes: 'all' });
			await tab.goto('/add');
			await until('the paste box', () =>
				tab.evaluate('return !!document.querySelector("textarea");')
			);
			await tab.evaluate(`
				const box = document.querySelector('textarea');
				box.value = '我们学习中文。你是哪国人？';
				box.dispatchEvent(new Event('input', { bubbles: true }));
				return true;`);
			await until('Save to be enabled', () =>
				tab.evaluate(`return ${SAVE_BUTTON} && !${SAVE_BUTTON}.disabled;`)
			);
			await tab.evaluate(`${SAVE_BUTTON}.click(); return true;`);
			const link = await until('the saved document', () => tab.evaluate(`return ${READ_LINK};`));
			await tab.evaluate(`location.href = ${JSON.stringify(link)}; return true;`);

			const before = await until('words', async () =>
				(await spans()).length > 2 ? spans() : null
			);
			const [a, b] = before; // 我们 and 学习, or however the analyzer cut them: adjacent words
			await tap(a[0]);
			await press('Join with next');
			const t0 = Date.now();
			await until('the joined word', async () =>
				(await spans()).some(([s, e]) => s === a[0] && e === b[1]) ? true : null
			);
			const joinMs = Date.now() - t0;

			await tap(a[0]);
			const cut = a[1] - a[0];
			await until('the split option', () =>
				tab.evaluate(
					`const bs = [...document.querySelectorAll('.sheet button')].filter((b) => (b.getAttribute('aria-label') ?? '').startsWith('Split')); const b = bs[${cut - 1}]; if (!b) return null; b.click(); return true;`
				)
			);
			const splitBack = await until('the split to show', async () =>
				(await spans()).some(([s, e]) => s === a[0] && e === a[1]) ? true : null
			);

			// The word just before 。 cannot join what follows it.
			const last = (await spans()).find(([, e]) => e === 6);
			await tap(last[0]);
			await press('Join with next');
			const refusal = await until('the refusal', () =>
				tab.evaluate(`return document.querySelector('.sheet [role="alert"]')?.textContent ?? null;`)
			);
			await press('Cancel');

			await tap(a[0]);
			await press('Join with next');
			await until('joined again', async () =>
				(await spans()).some(([s, e]) => s === a[0] && e === b[1]) ? true : null
			);
			await tab.goto('/diagnostics');
			const listed = await until('the corrections list', () =>
				tab.evaluate(
					`const dd = [...document.querySelectorAll('dt')].find((d) => d.textContent === 'Corrections')?.nextElementSibling; return dd && dd.querySelector('button') ? dd.textContent : null;`
				)
			);
			// The newest correction is first: the join just made.
			await tab.evaluate(
				`[...document.querySelectorAll('dt')].find((d) => d.textContent === 'Corrections').nextElementSibling.querySelector('button').click(); return true;`
			);
			await until('the undo note', () =>
				tab.evaluate(`return /back to how the segmenter/.test(document.body.textContent) || null;`)
			);
			await tab.goto(link.replace(BASE, ''));
			const after = await until('words again', async () =>
				(await spans()).length > 2 ? spans() : null
			);
			const restored = JSON.stringify(after) === JSON.stringify(before);

			return {
				pass: joinMs < 1000 && splitBack && /boundary/.test(refusal) && restored,
				joinMs,
				listed: listed.trim().slice(0, 80),
				refusal,
				restored
			};
		} finally {
			await tab.close();
		}
	},

	// The reader's work survives the site's storage being wiped (spec 005): mark two words, let the
	// copy reach the reader service, clear everything the origin stores, and restore. Needs
	// scripts/termux/reader-service.py on 127.0.0.1:8765, reachable from the browser (adb reverse
	// on the emulator), and preferably a fresh --root so "latest" is this run's copy.
	async wipe() {
		const service = valueOf('--service') ?? 'http://127.0.0.1:8765';
		const tab = await openTab('about:blank');
		const words = async () =>
			tab.evaluate(
				`return [...new Set([...document.querySelectorAll('.reading .token.state-known')].map((b) => b.textContent))];`
			);
		try {
			// Start from nothing, so the library holds only this run's document: with others
			// present, "the first document" after a restore is not necessarily the one marked.
			await tab.send('Storage.clearDataForOrigin', { origin: appOrigin, storageTypes: 'all' });
			await tab.goto('/');
			await tab.evaluate(
				`localStorage.setItem('reader.copyDelays', JSON.stringify({ quiet: 500, every: 3000 })); return true;`
			);
			await tab.goto('/add');
			await until('the paste box', () =>
				tab.evaluate('return !!document.querySelector("textarea");')
			);
			await tab.evaluate(
				`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Load sample text')).click(); return true;`
			);
			await until('Save to be enabled', () =>
				tab.evaluate(`return ${SAVE_BUTTON} && !${SAVE_BUTTON}.disabled;`)
			);
			await tab.evaluate(`${SAVE_BUTTON}.click(); return true;`);
			const link = await until('the saved document', () => tab.evaluate(`return ${READ_LINK};`));
			await tab.evaluate(`location.href = ${JSON.stringify(link)}; return true;`);
			for (const index of [0, 2]) {
				await until(`word ${index} to mark`, () =>
					tab.evaluate(`
						const word = [...document.querySelectorAll('.reading button.token')].filter((b) => !b.className.includes('state-known'))[${index === 0 ? 0 : 1}];
						if (!word) return null;
						word.click();
						return true;
					`)
				);
				await until('the Known choice', () =>
					tab.evaluate(`
						const choice = [...document.querySelectorAll('.choice')].find((b) => b.textContent.includes('Known'));
						if (!choice) return null;
						choice.click();
						return true;
					`)
				);
				await until('the menu to close', () =>
					tab.evaluate(`return !document.querySelector('.choices');`)
				);
			}
			const marked = await until('two marked words', async () => {
				const list = await words();
				return list.length >= 2 ? list : null;
			});

			const copied = await until(
				'the copy to reach the service with both marks',
				async () => {
					const response = await fetch(`${service}/backup/latest`).catch(() => null);
					if (!response?.ok) return null;
					const copy = await response.json();
					// Every word shown as known, not merely two: an older copy from an earlier run would
					// satisfy "two", and the restore would then rightly bring back that older state.
					const known = new Set(
						copy.states.filter((s) => s.state === 'known').map((s) => s.surface)
					);
					return marked.every((word) => known.has(word)) ? copy : null;
				},
				30000,
				500
			);

			// Leave the page first: the open database holds the files a wipe must remove.
			await tab.send('Page.navigate', { url: 'about:blank' });
			await until('the page to be gone', () =>
				tab.evaluate(`return location.href === 'about:blank';`)
			);
			await tab.send('Storage.clearDataForOrigin', { origin: appOrigin, storageTypes: 'all' });

			await tab.goto('/');
			await until(
				'the restore offer',
				() =>
					tab.evaluate(
						`return [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Restore');`
					),
				30000
			);
			const emptyBeforeRestore = await tab.evaluate(`return ${READ_LINKS};`);
			await tab.evaluate(
				`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Restore').click(); return true;`
			);
			// A restored text is listed under Texts: wait for the restore to finish, then look there.
			await until(
				'the restore to finish',
				() =>
					tab.evaluate(
						`return ![...document.querySelectorAll('button')].some((b) => /^Restor/.test(b.textContent.trim()));`
					),
				30000
			);
			await tab.goto('/texts');
			const restoredLink = await until(
				'the restored document',
				() => tab.evaluate(`return ${READ_LINK};`),
				30000
			);
			await tab.evaluate(`location.href = ${JSON.stringify(restoredLink)}; return true;`);
			const restored = await until(
				'the marks to be back',
				async () => {
					const list = await words();
					return list.length >= 2 ? list : null;
				},
				30000
			);
			return {
				pass:
					emptyBeforeRestore === 0 &&
					restored.length === marked.length &&
					restored.every((w) => marked.includes(w)),
				marked,
				copiedStates: copied.states.length,
				emptyBeforeRestore,
				restored
			};
		} finally {
			await tab.close();
		}
	},

	// A video without subtitles, transcribed by Reader itself (spec 008): readable as lines arrive,
	// and an ordinary document once the transcript is done. Needs make-fixtures.sh's fixture-live
	// served by the reader service on 127.0.0.1:8765. Downloads the speech model (239 MB) from Hugging
	// Face into the fresh profile, so it is slow, like `model`.
	async live() {
		const tab = await openTab('about:blank');
		try {
			await importFromTermux(tab, 'Test clip without subtitles');
			await tab.evaluate(ALL_LINES);
			await until(
				'the live page',
				() => tab.evaluate(`return location.pathname.includes('/live/');`),
				30000
			);
			// What the page says before there is anything to read: a bar or the offer, not a blank.
			const waitingLabel = await until(
				'something to show before the first lines',
				() =>
					tab.evaluate(`return document.querySelector('.progress')?.textContent?.trim() || null;`),
				10000,
				100
			).catch(() => null);
			await until(
				'the offer to download the speech model',
				() =>
					tab.evaluate(`
						const button = [...document.querySelectorAll('.speech-model button')].find((b) => b.textContent.includes('Download'));
						if (!button) return null;
						button.click();
						return true;
					`),
				20000,
				250
			);
			// The download and the calibration are the device's, not the page's: timed from when both end.
			await until(
				'the model downloaded and calibrated',
				() => tab.evaluate(`return document.querySelector('.speech-model') ? null : true;`),
				900000,
				1000
			);
			const ready = Date.now();
			const firstLines = await until(
				'the first transcribed lines',
				() => tab.evaluate(`return document.querySelectorAll('.lines p').length || null;`),
				60000,
				250
			);
			const secondsToFirstLines = (Date.now() - ready) / 1000;
			const word = await tab.evaluate(`
				const button = document.querySelector('.lines button.token');
				button.click();
				return button.textContent;
			`);
			const meaning = await until('a meaning for the tapped word', () =>
				tab.evaluate(`
					const sheet = document.querySelector('.meanings');
					return sheet && !sheet.textContent.includes('Looking up') ? sheet.innerText.slice(0, 80) : null;
				`)
			);
			const markingHidden = await tab.evaluate(`return !document.querySelector('.choices');`);
			await tab.evaluate(`document.querySelector('.cancel')?.click(); return true;`);
			const stored = await until(
				'the finished transcript to become a stored document',
				() =>
					tab.evaluate(`
						const video = document.querySelector('video');
						const lines = document.querySelectorAll('.lines p').length;
						${PLAY} if (!location.pathname.includes('/read/') || !video || !(video.duration > 0) || !lines) return null;
						return { url: location.pathname + location.search, lines };
					`),
				180000,
				500
			);
			const method = await tab
				.evaluate(
					`
				const id = location.pathname.split('/').filter(Boolean).pop();
				const media = await (await navigator.storage.getDirectory()).getDirectoryHandle('media');
				const file = await (await (await media.getDirectoryHandle(id)).getFileHandle('media.zh.method.json')).getFile();
				return JSON.parse(await file.text());
			`
				)
				.catch((error) => ({ error: String(error) }));
			const diagnostics = await tab.evaluate(`
				return { isolated: self.crossOriginIsolated, cores: navigator.hardwareConcurrency };
			`);
			return {
				pass:
					secondsToFirstLines < 20 &&
					!!meaning &&
					markingHidden &&
					stored.lines >= firstLines &&
					method?.model === 'sense-voice-small-int8' &&
					!!waitingLabel,
				waitingLabel,
				secondsToFirstLines,
				firstLines,
				word,
				meaning,
				markingHidden,
				stored,
				method,
				diagnostics
			};
		} finally {
			await tab.close();
		}
	},

	// Tapping a word shows its pinyin and meaning, and links its sentence to a translator. Opens
	// the first document in the library, so run after anything that saved one (media, words).
	async lookup() {
		const tab = await openTab('about:blank');
		try {
			await tab.goto('/texts');
			const link = await until('a document in the library', () =>
				tab.evaluate(`return ${READ_LINK};`)
			);
			await tab.evaluate(`location.href = ${JSON.stringify(link)}; return true;`);
			const word = await until('a word to tap', () =>
				tab.evaluate(`
					const button = [...document.querySelectorAll('.reading button.token')].find((b) => b.textContent.length > 1);
					if (!button) return null;
					button.click();
					const plain = button.cloneNode(true); plain.querySelectorAll('rt').forEach((rt) => rt.remove()); return plain.textContent;
				`)
			);
			const started = Date.now();
			const shown = await until(
				'the meaning to appear',
				() =>
					tab.evaluate(`
						const sheet = document.querySelector('.meanings');
						if (!sheet || sheet.textContent.includes('Looking up')) return null;
						return {
							meaning: sheet.innerText.slice(0, 200),
							translate: document.querySelector('.sheet a[aria-label="Translate sentence"]')?.href ?? null
						};
					`),
				30000
			);
			const sentence =
				shown.translate && decodeURIComponent(new URL(shown.translate).searchParams.get('text'));
			return {
				pass:
					!!shown.translate &&
					sentence.includes(word) &&
					/[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ]/.test(shown.meaning),
				word,
				secondsToMeaning: (Date.now() - started) / 1000,
				meaning: shown.meaning,
				sentence
			};
		} finally {
			await tab.close();
		}
	},

	// Spec 007: what happens on the stage is recorded as encounters, and the attention question is
	// asked over the next page after leaving. Needs the fixture-media job served, as for `media`.
	async encounters() {
		const tab = await openTab('about:blank');
		try {
			await importFromTermux(tab, 'Test clip, 45 s');
			await until(
				'the video to be playable',
				() =>
					tab.evaluate(`${PLAY} return document.querySelector('video')?.readyState >= 2 || null;`),
				60000,
				250
			);
			// Play 2 s → 34 s at double speed: 16 s, past the 10 s that makes the question worth asking.
			await tab.evaluate(`
				const video = document.querySelector('video');
				video.muted = true;
				video.currentTime = 2;
				video.playbackRate = 2;
				await video.play();
				await new Promise((r) => { const t = setInterval(() => { if (video.currentTime >= 34) { clearInterval(t); r(); } }, 100); });
				return true;
			`);
			const tapWord = (then) =>
				tab.evaluate(`
					const word = document.querySelector('.media.stage .subtitles button.token');
					if (!word) return null;
					word.click();
					await new Promise((r) => setTimeout(r, 300));
					const button = [...document.querySelectorAll('.sheet button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent.trim()) === ${JSON.stringify(then)});
					if (!button) return null;
					button.click();
					const plain = word.cloneNode(true); plain.querySelectorAll('rt').forEach((rt) => rt.remove()); return plain.textContent;
				`);
			// Spec 013: no "I knew it"; a mistaken tap is undone instead, and leaves no lookup.
			const checked = await until('a tap undone', () => tapWord('Undo tap'));
			const looked = await until('a word looked up', () => tapWord('Cancel'));
			// US2: the word now has a memory, so it is coloured by recall, and its sheet says so.
			const coloured = await until('the looked-up word coloured by recall', () =>
				tab.evaluate(`
					const word = document.querySelector('.media.stage .subtitles button.token');
					// Just looked up: still being learned, so fragile (colourBand).
					if (!word || !/recall-4/.test(word.className)) return null;
					word.click();
					await new Promise((r) => setTimeout(r, 300));
					const said = [...document.querySelectorAll('.sheet p')].map((p) => p.textContent.trim()).filter((t) => t.startsWith('Reading:')).join(' | ');
					document.querySelector('.sheet button[aria-label="Cancel"]').click();
					return { className: word.className, said };
				`)
			);
			await tab.evaluate(`
				document.querySelector('button[aria-label^="Replay"]').click();
				await new Promise((r) => setTimeout(r, 1200));
				const video = document.querySelector('video');
				video.currentTime = 40;
				await new Promise((r) => setTimeout(r, 800));
				video.pause();
				document.querySelector('.back-to-videos').click();
				return true;
			`);
			await until('leaving for the library', () =>
				tab.evaluate(`${LATER} return !location.pathname.includes('/read/') || null;`)
			);
			// The session's card, under More → Sessions since 2026-10-18.
			await openSessions(tab);
			const asked = await until('the attention question', () =>
				tab.evaluate(`
					const card = document.querySelector('.session-card');
					if (!card) return null;
					card.open = true;
					const choice = [...card.querySelectorAll('.answer-options button')].find((b) => b.textContent.trim().startsWith('Just'));
					if (!choice) return null;
					choice.click();
					return true;
				`)
			);
			await until('the answer saved', () =>
				tab.evaluate(`return document.body.innerText.includes('Current answer: Just') || null;`)
			);
			await tab.goto('/diagnostics');
			const recorded = await until('the session on Diagnostics', () =>
				tab.evaluate(`
					const sitting = document.querySelector('.sitting');
					if (!sitting) return null;
					return [...sitting.querySelectorAll('.encounters li')].map((li) => li.textContent.replace(/\\s+/g, ' ').trim());
				`)
			);
			const kinds = recorded.map((line) => line.split(/[ ·]/)[0]);
			const want = ['played', 'tap-undone', 'lookup', 'replay', 'seek', 'attention'];
			return {
				pass:
					asked &&
					want.every((kind) => kinds.includes(kind)) &&
					recorded.some((line) => line.startsWith('tap-undone') && line.includes(checked)) &&
					!recorded.some((line) => line.startsWith('check')) &&
					recorded.some((line) => line.startsWith('lookup') && line.includes('2×')) &&
					recorded.some((line) => line.includes('"answer":"some"')) &&
					recorded.some((line) => /^seek.*"fromMs":3\d{4},"toMs":40\d{3}/.test(line)) &&
					/^Reading: \d+% today/.test(coloured.said),
				coloured,
				checked,
				looked,
				recorded
			};
		} finally {
			await tab.close();
		}
	},

	// Spec 007 US3: a word looked up on the stage becomes a card, shown in its sentence; Again brings
	// it back in the same session, Easy finishes it. Needs the fixture-media job served.
	// Issue #9 (make-fixtures.sh's fixture-video-*, a reader service on the build's port): one video
	// shared twice. The second download replaces the first document, so the library keeps one entry
	// with its progress; then the read page's Chinese switch does the same from the kept tracks, the
	// video moved, not lost. Neither replaced document is listed in More as deleted.
	async newsubtitles() {
		const tab = await openTab('about:blank');
		const reading = `${PLAY} if (!location.pathname.includes('/read/')) return null;
			const lines = [...document.querySelectorAll('.lines p')].map((p) => p.textContent);
			const select = [...document.querySelectorAll('.english-choice label')].find((l) => l.textContent.trim().startsWith('Chinese'))?.querySelector('select');
			const video = document.querySelector('video');
			return lines.length > 3 ? { path: location.pathname, roman: lines.filter((l) => l.includes('roman line')).length, lines: lines.length, chinese: select ? [...select.options].map((o) => o.value + (o.selected ? '*' : '')) : [], video: video ? Math.round(video.duration || 0) : null } : null;`;
		const library = `const items = [...document.querySelectorAll('.library.collection a[href*="/document/"]')].filter((a) => a.textContent.includes('Test clip, one video'));
			if (!items.length) return null;
			return { entries: items.length, watched: items[0].querySelector('.watched')?.style.width ?? null, resume: document.querySelector('.continue-card')?.getAttribute('href') ?? null, offered: [...document.querySelectorAll('.fresh li')].filter((li) => li.textContent.includes('one video')).length };`;
		const back = async () => {
			await tab.evaluate(
				`(document.querySelector('.back-to-videos') ?? document.querySelector('a.back')).click(); return true;`
			);
			await until('the library', () =>
				tab.evaluate(`${LATER} return !location.pathname.includes('/read/') || null;`)
			);
		};
		try {
			await importFromTermux(tab, 'Test clip, one video');
			await tab.evaluate(ALL_LINES);
			const first = await until('the first import', () => tab.evaluate(reading), 60000, 250);
			await tab.evaluate(
				`const v = document.querySelector('video'); v.muted = true; v.play(); return true;`
			);
			// Past 10 s: a shorter session is not listed (#32), and Continue watching comes from it.
			await until(
				'11 s played',
				() => tab.evaluate(`return document.querySelector('video').currentTime > 11 || null;`),
				30000,
				250
			);
			await tab.evaluate(`document.querySelector('video').pause(); return true;`);
			await back();
			const watched = await until(
				'progress in the library',
				() =>
					tab.evaluate(
						library.replace(
							'return {',
							"if (!document.querySelector('.library.collection .watched')) return null; return {"
						)
					),
				20000,
				250
			);

			await until(
				'the second download under New from Termux',
				() =>
					tab.evaluate(`const item = [...document.querySelectorAll('.fresh li')].find((li) => li.textContent.includes('(again)'));
					if (!item) return null; item.querySelector('button').click(); return true;`),
				30000,
				250
			);
			const again = await until(
				'the re-import',
				() =>
					tab.evaluate(
						reading.replace(
							'return lines.length',
							`if (location.pathname === ${JSON.stringify(first.path)}) return null; return lines.length`
						)
					),
				60000,
				250
			);
			await back();
			const afterShare = await until(
				'the library after sharing again',
				() =>
					tab.evaluate(
						library.replace(
							'return {',
							"if (!document.querySelector('.library.collection .watched')) return null; return {"
						)
					),
				20000,
				250
			);

			await tab.evaluate(
				`[...document.querySelectorAll('a[href*="/document/"]')].find((a) => a.textContent.includes('one video')).click(); return true;`
			);
			await until('the video again', () => tab.evaluate(reading), 30000, 250);
			await tab.evaluate(`const select = [...document.querySelectorAll('.english-choice label')].find((l) => l.textContent.trim().startsWith('Chinese')).querySelector('select');
				select.value = 'track.zh-Hans.vtt'; select.dispatchEvent(new Event('change', { bubbles: true })); return true;`);
			const switched = await until(
				'the switched subtitles',
				() =>
					tab.evaluate(
						reading.replace(
							'return lines.length',
							`if (location.pathname === ${JSON.stringify(again.path)}) return null; if (!(document.querySelector('video')?.duration > 0)) return null; return lines.length`
						)
					),
				60000,
				250
			);
			await back();
			const afterSwitch = await until(
				'the library after switching',
				() =>
					tab.evaluate(
						library.replace(
							'return {',
							"if (!document.querySelector('.library.collection .watched')) return null; return {"
						)
					),
				20000,
				250
			);
			await tab.goto('/diagnostics');
			await until('More', () =>
				tab.evaluate(`return document.querySelectorAll('details.group').length > 0 || null;`)
			);
			const listedAsDeleted = await tab.evaluate(
				`return [...document.querySelectorAll('details.group')].some((g) => g.textContent.includes('Test clip, one video'));`
			);
			return {
				pass:
					first.roman > 0 &&
					!!watched.watched &&
					again.roman === 0 &&
					again.chinese.join(',') === 'track.zh.vtt*,track.zh-Hans.vtt' &&
					afterShare.entries === 1 &&
					afterShare.offered === 0 &&
					afterShare.watched === watched.watched &&
					afterShare.resume?.endsWith(again.path.split('/').pop()) &&
					switched.roman === switched.lines &&
					switched.video > 40 &&
					afterSwitch.entries === 1 &&
					afterSwitch.watched === watched.watched &&
					afterSwitch.resume?.endsWith(switched.path.split('/').pop()) &&
					!listedAsDeleted,
				first,
				watched,
				again,
				afterShare,
				switched,
				afterSwitch,
				listedAsDeleted
			};
		} finally {
			await tab.close();
		}
	},
	async cards() {
		const tab = await openTab('about:blank');
		try {
			await importFromTermux(tab, 'Test clip, 45 s');
			await until(
				'the video to be playable',
				() =>
					tab.evaluate(`${PLAY} return document.querySelector('video')?.readyState >= 2 || null;`),
				60000,
				250
			);
			await tab.evaluate(
				`const v = document.querySelector('video'); v.muted = true; v.currentTime = 10; v.play(); return true;`
			);
			await new Promise((r) => setTimeout(r, 1500));
			const word = await until('a word looked up', () =>
				tab.evaluate(`
					const word = document.querySelector('.media.stage .subtitles button.token');
					if (!word) return null;
					word.click();
					await new Promise((r) => setTimeout(r, 300));
					document.querySelector('.sheet button[aria-label="Cancel"]').click();
					const plain = word.cloneNode(true); plain.querySelectorAll('rt').forEach((rt) => rt.remove()); return plain.textContent;
				`)
			);
			await tab.evaluate(
				`(document.querySelector('.back-to-videos') ?? document.querySelector('a.back')).click(); return true;`
			);
			await until('the library', () =>
				tab.evaluate(`return !location.pathname.includes('/read/') || null;`)
			);
			await tab.evaluate(`
				const skip = [...document.querySelectorAll('.sheet button')].find((b) => b.textContent.trim() === 'Skip');
				skip?.click();
				[...document.querySelectorAll('nav.tabs a')].find((a) => a.textContent.includes('Cards')).click();
				return true;
			`);
			const card = await until('a card', () =>
				tab.evaluate(`
					const mark = document.querySelector('.card .sentence mark');
					const plain = (el) => { const c = el.cloneNode(true); c.querySelectorAll('rt').forEach((rt) => rt.remove()); return c.textContent.trim(); };
					// The target word hides its pinyin until the reveal; its context shows it.
					return mark ? { counts: document.querySelector('.subtitle')?.textContent.trim(), word: mark.textContent, wordPinyin: mark.querySelectorAll('rt').length, contextPinyin: mark.parentElement.querySelectorAll('rt').length, sentence: plain(mark.parentElement) } : null;
				`)
			);
			const started = Date.now();
			const shown = await until('the answer', () =>
				tab.evaluate(`
					document.querySelector('.card .reveal')?.click();
					const answer = document.querySelector('.card .answer');
					if (!answer || answer.textContent.includes('Looking up')) return null;
					return answer.textContent.slice(0, 120);
				`)
			);
			const grade = (label) =>
				tab.evaluate(`
					[...document.querySelectorAll('.card .grade')].find((b) => b.textContent.trim() === ${JSON.stringify(label)}).click();
					return true;
				`);
			await grade('Again');
			const back = await until('the card again', () =>
				tab.evaluate(`
					const mark = document.querySelector('.card .sentence mark');
					return mark && !document.querySelector('.card .grade') ? mark.textContent : null;
				`)
			);
			const secondsToNext = (Date.now() - started) / 1000;
			await tab.evaluate(`document.querySelector('.card .reveal').click(); return true;`);
			await until('grades', () =>
				tab.evaluate(`return document.querySelector('.card .grade') ? true : null;`)
			);
			// Easy, not Good: Good leaves a card answered Again in learning, due again within the
			// 20-minute learn-ahead, so with nothing else to review it would simply come back.
			await grade('Easy');
			const done = await until('done', () =>
				tab.evaluate(`return document.querySelector('.empty')?.textContent.trim() || null;`)
			);
			return {
				pass:
					card.word === word &&
					card.wordPinyin === 0 &&
					card.contextPinyin > 0 &&
					back === word &&
					/pinyin|[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ]/.test(shown) &&
					done.startsWith('Done'),
				word,
				card,
				shown,
				back,
				secondsToNext,
				done
			};
		} finally {
			await tab.close();
		}
	},

	// A Termux job with subtitles, imported from New from Termux and played. Needs make-fixtures.sh's
	// fixture-media job served by reader-service.py on 127.0.0.1:8765.
	// The library's extras: a picture taken from the video, and the shares of known, learning and
	// new words. English titles are not checked here: they need quick English's model, which a fresh
	// profile does not have and the library never downloads.
	async library() {
		const tab = await openTab('about:blank');
		try {
			await importFromTermux(tab, 'Test clip, 45 s');
			await tab.evaluate(ALL_LINES);
			await until(
				'the imported document to open',
				() =>
					tab.evaluate(
						`${PLAY} return location.pathname.includes('/read/') && document.querySelector('.player')?.duration > 0 || null;`
					),
				120000,
				250
			);
			// Seven seconds played, from the sixth line, past the recorder's 5 s flush: the library shows how
			// far that got.
			await tab.evaluate(`
				const player = document.querySelector('.player');
				player.muted = true;
				document.querySelectorAll('.seek')[5].click();
				return true;
			`);
			await new Promise((resolve) => setTimeout(resolve, 7000));
			await tab.goto('/');
			const shown = await until(
				'a picture and shares in the library',
				() =>
					tab.evaluate(`
						const picture = document.querySelector('.library img.picture');
						const meta = document.querySelector('.library .meta')?.textContent.replace(/\\s+/g, ' ').trim();
						const watched = document.querySelector('.library .watched')?.style.width;
						if (!picture?.naturalWidth || !meta?.includes('known') || !watched) return null;
						return { width: picture.naturalWidth, height: picture.naturalHeight, meta, watched };
					`),
				30000,
				250
			);
			return { pass: shown.width === 320 && /\d+% new/.test(shown.meta), ...shown };
		} finally {
			await tab.close();
		}
	},

	// "Stop after each line" on: a line stops at its end, and "next line" plays the next one rather
	// than stopping again at once (it did: the stop measured against the line before).
	async autostop() {
		const tab = await openTab('about:blank');
		try {
			await importFromTermux(tab, 'Test clip, 45 s');
			await until(
				'the imported document to open',
				() =>
					tab.evaluate(
						`${PLAY} return (location.pathname.includes('/read/') && document.querySelector('.player')?.duration > 0) || null;`
					),
				120000,
				250
			);
			await tab.evaluate(
				`localStorage.setItem('reader.pauseEachLine', 'true'); location.reload(); return true;`
			);
			await until('the player again', () =>
				tab.evaluate(`return document.querySelector('.player')?.duration > 0 || null;`)
			);
			await tab.evaluate(`
				const player = document.querySelector('.player');
				player.muted = true;
				// ▸ is in the list, built only off the stage (issue #1): there and back again.
				document.querySelector('[aria-label="All lines"]').click();
				await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
				document.querySelectorAll('.seek')[3].click();
				document.querySelector('.to-stage').click();
				return true;
			`);
			const stopped = await until(
				'line 3 to stop at its end',
				() =>
					tab.evaluate(`
						const player = document.querySelector('.player');
						return player.paused && player.currentTime > 0 ? player.currentTime : null;
					`),
				20000,
				100
			);
			await tab.evaluate(
				`document.querySelector('[aria-label="Next line"]').click(); return true;`
			);
			await new Promise((resolve) => setTimeout(resolve, 600));
			const after = await tab.evaluate(`
				const player = document.querySelector('.player');
				return { paused: player.paused, time: player.currentTime };
			`);
			// And the line it went on to stops at its own end.
			const next = await until(
				'the next line to stop at its end',
				() =>
					tab.evaluate(`
						const player = document.querySelector('.player');
						return player.paused ? player.currentTime : null;
					`),
				20000,
				100
			);
			return {
				pass: !after.paused && after.time > stopped && next > after.time,
				stopped,
				...after,
				next
			};
		} finally {
			await tab.close();
		}
	},

	// A sentence the subtitles cut over two lines, joined by hand with ⊕: shown as one line with
	// both lines' English, kept across a reload, and taken apart again with ✂.
	async sentences() {
		const tab = await openTab('about:blank');
		const state = `${PLAY}
			const box = document.querySelector('.all-english input');
			if (box && !box.checked) box.click();
			const first = document.querySelector('#line-0');
			// The list builds only the lines near the screen (#1): the count is in "N of M lines".
			const total = /of (\\d+) lines/.exec(document.querySelector('.all-english small')?.textContent ?? '');
			if (!total) return null;
			return {
				shown: Number(total[1]),
				chinese: [...(first?.querySelectorAll('.token') ?? [])].map((t) => t.textContent).join('').replace(/[^\\u4e00-\\u9fff]/g, ''),
				split: !!first?.querySelector('.split')
			};`;
		try {
			await importFromTermux(tab, 'Test clip, 45 s');
			await tab.evaluate(ALL_LINES);
			const before = await until(
				'the lines',
				async () => {
					const s = await tab.evaluate(state);
					return s.shown > 10 ? s : null;
				},
				120000,
				250
			);
			const second = await tab.evaluate(
				`return [...document.querySelectorAll('#line-1 .token')].map((t) => t.textContent).join('').replace(/[^\\u4e00-\\u9fff]/g, '');`
			);
			await tab.evaluate(`document.querySelector('#line-0 .join').click(); return true;`);
			const joined = await until('the two lines as one', async () => {
				const s = await tab.evaluate(state);
				return s.shown === before.shown - 1 ? s : null;
			});
			// The join is saved beside the video (sentences.json) as it is made; a moment to finish.
			await new Promise((resolve) => setTimeout(resolve, 1500));
			await tab.evaluate(`location.reload(); return true;`);
			const kept = await until(
				'the join after a reload',
				async () => {
					const s = await tab.evaluate(state);
					return s.shown === before.shown - 1 ? s : null;
				},
				60000,
				250
			);
			await tab.evaluate(`document.querySelector('#line-0 .split').click(); return true;`);
			const apart = await until('the lines apart again', async () => {
				const s = await tab.evaluate(state);
				return s.shown === before.shown ? s : null;
			});
			return {
				pass:
					joined.chinese === before.chinese + second &&
					joined.split &&
					kept.chinese === joined.chinese &&
					apart.chinese === before.chinese &&
					!apart.split,
				before,
				joined,
				apart
			};
		} finally {
			await tab.close();
		}
	},

	async media() {
		const tab = await openTab('about:blank');
		try {
			await importFromTermux(tab, 'Test clip, 45 s');
			await tab.evaluate(ALL_LINES);
			// A share imports by itself; nothing to press.
			const started = Date.now();
			const opened = await until(
				'the imported document to open with its player',
				() =>
					tab.evaluate(`
						const player = document.querySelector('.player');
						${PLAY} if (!location.pathname.includes('/read/') || !player || !(player.duration > 0)) return null;
						return { lines: document.querySelectorAll('.lines p').length, duration: player.duration, title: document.querySelector('h1')?.textContent };
					`),
				120000,
				250
			);
			const secondsToOpen = (Date.now() - started) / 1000;
			const followed = await until('the current line to follow a seek', () =>
				tab.evaluate(`
					const player = document.querySelector('.player');
					player.muted = true;
					if (player.paused) document.querySelectorAll('.seek')[5].click();
					const current = document.querySelector('.lines p.current');
					return current ? { current: current.id, time: player.currentTime } : null;
				`)
			);
			return {
				pass: opened.lines > 10 && followed.current === 'line-5',
				secondsToOpen,
				...opened,
				...followed
			};
		} finally {
			await tab.close();
		}
	},

	// Issue #33, a measurement: opening the player on a document with a film's 659 subtitle lines
	// (make one with make-fixtures.sh's clip and any long Chinese .vtt, titled "Test film lines,
	// 659 cues"), the CPU slowed 4x to stand in for the phone. Times navigation to a settled player,
	// on the stage and in the list, three times each.
	async playeropen() {
		const tab = await openTab('about:blank');
		try {
			await importFromTermux(tab, 'Test film lines, 659 cues');
			const path = await until(
				'the imported document',
				() =>
					tab.evaluate(
						`return ['/document/', '/read/'].some((p) => location.pathname.includes(p)) ? location.pathname : null`
					),
				120000,
				250
			);
			const id = path.match(/\d+/)[0];
			await tab.send('Emulation.setCPUThrottlingRate', { rate: 4 });
			const times = { stage: [], list: [] };
			for (const view of ['stage', 'list']) {
				for (let run = 0; run < 3; run++) {
					await tab.evaluate(
						`localStorage.setItem('reader.stage', '${view === 'stage'}'); return true;`
					);
					const started = Date.now();
					await tab.goto(`/read/${id}?t=0`);
					await until(
						'a settled player',
						() =>
							tab.evaluate(`
								const settled = document.querySelector('.player') && !/Opening|Loading|Reading…/.test(document.body.innerText);
								return settled && (${view === 'stage'} || document.querySelector('.lines p .token')) ? true : null;
							`),
						60000,
						25
					);
					times[view].push(Date.now() - started);
				}
			}
			await tab.send('Emulation.setCPUThrottlingRate', { rate: 1 });
			const lines = await tab.evaluate(`return document.querySelectorAll('.lines p').length`);
			return { pass: true, msToSettled: times, linesBuilt: lines };
		} finally {
			await tab.close();
		}
	},

	// Find videos (spec 015, quickstart §2). Needs the reader service on port 18765 started with
	// READER_YTDLP=scripts/verify-in-browser/ytdlp-stub.py, READER_OPENER=…/opener-stub.sh,
	// READER_ROOT=<its root> and YTDLP_STUB_LOG=<a file>, and a verification-mode build. The stub's
	// first video's words come in as mature Anki words; then a search must stream
	// four results into their groups, the bar must re-sort without asking yt-dlp again, Download must
	// start a job, and the learning data must be the same before and after.
	async findvideos() {
		const tab = await openTab('about:blank');
		const { readFileSync, existsSync } = await import('node:fs');
		const stubCalls = () =>
			existsSync(process.env.YTDLP_STUB_LOG ?? '')
				? readFileSync(process.env.YTDLP_STUB_LOG, 'utf8').trim().split('\n').filter(Boolean).length
				: 0;
		const setValue = (selector, prototype, value) => `
			const field = document.querySelector(${JSON.stringify(selector)});
			Object.getOwnPropertyDescriptor(${prototype}.prototype, 'value').set.call(field, ${JSON.stringify(value)});
			field.dispatchEvent(new Event('input', { bubbles: true }));
			return true;`;
		const exported = async () => {
			await tab.goto('/cards/tuning');
			await until('the export', () =>
				tab.evaluate(
					`return [...document.querySelectorAll('button')].some((b) => b.textContent === 'Export learning data')`
				)
			);
			await tab.evaluate(`
				window.tuningExport = null;
				const original = URL.createObjectURL;
				URL.createObjectURL = function (blob) { window.tuningExport = blob.text(); return original.call(URL, blob); };
				[...document.querySelectorAll('button')].find((b) => b.textContent === 'Export learning data').click();
				return true;`);
			await until('the exported data', () => tab.evaluate('return !!window.tuningExport'));
			return JSON.stringify(
				(await tab.evaluate('return JSON.parse(await window.tuningExport)')).words
			);
		};
		try {
			await tab.send('Storage.clearDataForOrigin', { origin: appOrigin, storageTypes: 'all' });
			// Known words come from an Anki import: the word sheet only retires words now (ADR-0040).
			await tab.goto('/diagnostics');
			await until('Anki import', () =>
				tab.evaluate(`return !!document.querySelector('input[aria-label="Anki export"]')`)
			);
			const known = ['我们', '一起', '看书', '你', '看', '我'].map((word) => ({
				word,
				level: 'mature',
				stability: 200,
				type: 2,
				lapses: 0,
				suspended: false,
				difficulty: 5,
				lastReview: new Date(Date.now() - 86_400_000).toISOString()
			}));
			await tab.evaluate(`
				const payload = { format: 2, profile: 'Verification', collectionModified: '2020-01-01T00:00:00Z', exportedAt: '2020-01-01T00:00:00Z', words: ${JSON.stringify(known)} };
				const input = document.querySelector('input[aria-label="Anki export"]');
				const transfer = new DataTransfer();
				transfer.items.add(new File([JSON.stringify(payload)], 'words.json'));
				input.files = transfer.files;
				input.dispatchEvent(new Event('change', { bubbles: true }));
				return true;`);
			await until('the import preview', () =>
				tab.evaluate(
					`return [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Import')`
				)
			);
			await tab.evaluate(
				`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Import').click(); return true;`
			);
			await until('the seed imported', () =>
				tab.evaluate(`return document.body.textContent.includes('Imported:')`)
			);
			const before = await exported();

			await tab.goto('/find');
			await until('the search box', () =>
				tab.evaluate('return !!document.querySelector("input[type=search]")')
			);
			await tab.evaluate(setValue('input[type=search]', 'HTMLInputElement', '书'));
			const started = Date.now();
			await tab.evaluate(
				`document.querySelector('form.search button[type=submit]').click(); return true;`
			);
			const firstScoredMs = await until(
				'a first scored result',
				() => tab.evaluate(`return document.body.innerText.includes('% known') ? true : null`),
				60000,
				50
			).then(() => Date.now() - started);
			await until(
				'every result settled',
				() =>
					tab.evaluate(
						`return !document.body.innerText.includes('Fetching its subtitles') && !document.body.innerText.includes('Searching YouTube') ? true : null`
					),
				60000,
				100
			);
			const groups = async () =>
				tab.evaluate(`
					document.querySelectorAll('details').forEach((d) => (d.open = true));
					const titles = (root) => root ? [...root.querySelectorAll('.result .title')].map((t) => t.textContent) : [];
					const details = (word) => [...document.querySelectorAll('details')].find((d) => d.querySelector('summary').textContent.includes(word));
					return {
						heading: document.querySelector('section h2')?.textContent,
						fits: titles(document.querySelector('section[aria-label="Videos that fit"]')),
						pending: titles(document.querySelector('section[aria-label="Still to score"]')),
						below: titles(details('Below')),
						noChinese: titles(details('No Chinese')),
						tryAgain: document.body.innerText.includes('Try again'),
						figures: [...document.querySelectorAll('.figures')].map((f) => f.textContent.replace(/\\s+/g, ' ').trim())
					};`);
			const first = await groups();
			const callsBefore = stubCalls();
			await tab.evaluate(setValue('input[type=range]', 'HTMLInputElement', '70'));
			const lowered = await groups();
			const callsAfter = stubCalls();

			await tab.evaluate(`
				const result = [...document.querySelectorAll('.result')].find((r) => r.textContent.includes('你好朋友'));
				[...result.querySelectorAll('button')].find((b) => b.textContent === 'Download').click();
				return true;`);
			const job = await until('the download job', async () => {
				const response = await fetch('http://127.0.0.1:18765/downloads').catch(() => null);
				const jobs = response?.ok ? await response.json() : [];
				return jobs.find((j) => (j.progress?.url ?? j.title ?? '').includes('vidAuto')) ?? null;
			});
			const after = await exported();
			return {
				pass:
					first.fits.length === 1 &&
					first.fits[0] === '我们一起看书' &&
					first.below.includes('你好朋友') &&
					first.noChinese.includes('English only') &&
					first.pending.includes('太多请求') &&
					first.tryAgain &&
					lowered.heading?.includes('70 %') &&
					callsAfter === callsBefore &&
					!!job &&
					before === after,
				firstScoredMs,
				first,
				lowered: { heading: lowered.heading, fits: lowered.fits, below: lowered.below },
				stubCalls: callsAfter,
				job: job?.job,
				historyUnchanged: before === after
			};
		} finally {
			await tab.close();
		}
	},

	// Stories (spec 016, 018). Needs the reader service on port 18765 started with STORY_STUB=1,
	// READER_STORY=scripts/termux/story.py, READER_LAPTOP_URLS=http://127.0.0.1:9 (no laptop),
	// SPEAK_STUB=1 and READER_SPEAK=scripts/termux/speak.py (ffmpeg on PATH), and a
	// verification-mode build. A third story is spoken and must open as audio. A story is written on the phone, shown with its figures; Discard keeps
	// nothing; Save and read saves one text titled "Story · <date>" and opens it. A story shown and
	// left is still there on coming back, until it is saved or discarded.
	async story() {
		const tab = await openTab('about:blank');
		const exported = async () => {
			await tab.goto('/cards/tuning');
			await until('the export', () =>
				tab.evaluate(
					`return [...document.querySelectorAll('button')].some((b) => b.textContent === 'Export learning data')`
				)
			);
			await tab.evaluate(`
				window.tuningExport = null;
				const original = URL.createObjectURL;
				URL.createObjectURL = function (blob) { window.tuningExport = blob.text(); return original.call(URL, blob); };
				[...document.querySelectorAll('button')].find((b) => b.textContent === 'Export learning data').click();
				return true;`);
			await until('the exported data', () => tab.evaluate('return !!window.tuningExport'));
			return JSON.stringify(
				(await tab.evaluate('return JSON.parse(await window.tuningExport)')).words
			);
		};
		const texts = async () => {
			await tab.goto('/texts');
			return until('the texts list', () =>
				tab.evaluate(
					`return document.querySelector('h1') ? { n: document.querySelectorAll('.library a, .library li').length } : null`
				)
			);
		};
		const ask = async () => {
			await tab.goto('/story');
			await until('the story button', () =>
				tab.evaluate(
					`const b = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Write me a story'); if (!b) return null; b.click(); return true;`
				)
			);
			return until(
				'a story',
				() =>
					tab.evaluate(`
						const story = document.querySelector('article.story');
						return story ? { text: story.textContent, figures: document.querySelector('.figures').textContent.replace(/\\s+/g, ' ').trim() } : null;`),
				60000,
				250
			);
		};
		try {
			await tab.send('Storage.clearDataForOrigin', { origin: appOrigin, storageTypes: 'all' });
			await tab.goto('/');
			const before = await exported();
			const textsBefore = await texts();
			const first = await ask();
			// Left and come back to: still there, not saved anywhere yet.
			await tab.goto('/texts');
			await tab.goto('/story');
			const kept = await until('the unsaved story kept', () =>
				tab.evaluate(`return document.querySelector('article.story')?.textContent ?? null`)
			);
			await tab.evaluate(
				`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Discard').click(); return true;`
			);
			await tab.goto('/story');
			const keptAfterDiscard = await until('the story page after Discard', () =>
				tab.evaluate(
					`return [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Write me a story') ? { story: !!document.querySelector('article.story') } : null`
				)
			);
			const afterDiscard = await exported();
			const textsAfterDiscard = await texts();
			const second = await ask();
			await tab.evaluate(
				`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Save and read').click(); return true;`
			);
			const opened = await until('the story opened', () =>
				tab.evaluate(
					`return location.pathname.includes('/read/') && document.querySelector('.reading') ? { path: location.pathname, text: document.querySelector('.reading').textContent.replace(/\\s+/g, '') } : null`
				)
			);
			// Spec 018: the third story spoken (SPEAK_STUB), imported and opened as audio with its lines.
			const third = await ask();
			await tab.evaluate(
				`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Save and listen').click(); return true;`
			);
			const spoken = await (async () => {
				try {
					return await until(
						'the spoken story opened',
						() =>
							tab.evaluate(
								`return location.pathname.includes('/document/') && document.body.innerText.includes('Story ·') ? { path: location.pathname } : null`
							),
						60000,
						250
					);
				} catch (error) {
					const page = await tab.evaluate(
						`return location.pathname + ' | ' + document.body.innerText.slice(0, 400)`
					);
					throw new Error(`${error.message}; page: ${page}`, { cause: error });
				}
			})();
			await tab.evaluate(`document.querySelector('a.play')?.click(); return true;`);
			const player = await until(
				'its player and lines',
				() =>
					tab.evaluate(
						`const p = document.querySelector('.player'); return p && p.duration > 0 ? { duration: p.duration, lines: ${JSON.stringify('')} + document.body.innerText.includes('市场') } : null`
					),
				60000,
				250
			);
			const title = await (async () => {
				await tab.goto('/texts');
				return until('the saved story in Texts', () =>
					tab.evaluate(
						`return [...document.querySelectorAll('a')].map((a) => a.textContent).find((t) => t.includes('Story ·')) ?? null`
					)
				);
			})();
			return {
				pass:
					first.text.includes('市场') &&
					first.figures.includes('on the phone') &&
					kept === first.text &&
					!keptAfterDiscard.story &&
					before === afterDiscard &&
					textsBefore.n === textsAfterDiscard.n &&
					opened.text.includes('市场') &&
					!!title &&
					third.text.includes('市场') &&
					player.duration > 0,
				first,
				second: second.figures,
				keptOnReturn: kept === first.text,
				goneAfterDiscard: !keptAfterDiscard.story,
				discardKeptNothing: before === afterDiscard && textsBefore.n === textsAfterDiscard.n,
				opened: opened.path,
				title,
				spoken: { ...spoken, ...player }
			};
		} finally {
			await tab.close();
		}
	},

	async model() {
		const tab = await openTab('about:blank');
		const console_ = [];
		try {
			await tab.send('Runtime.enable');
			await tab.send('Log.enable');
			tab.onEvent((method, params) => {
				if (method === 'Runtime.exceptionThrown')
					console_.push(
						'EXC: ' +
							(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text)
					);
				if (method === 'Log.entryAdded' && params.entry.level === 'error')
					console_.push('ERR: ' + params.entry.text);
			});

			await tab.goto('/diagnostics');
			// Wait for a REAL segmentation, not the loading placeholder. Treating '…' as the
			// baseline made an earlier run pass on the dictionary merely finishing loading.
			const before = await until('a real device probe', async () => {
				const text = await tab.evaluate(
					'return document.querySelector("code.probe")?.textContent || ""'
				);
				return text.includes('|') ? text : null;
			});

			const clicked = await tab.evaluate(`
				const b = [...document.querySelectorAll('button')].find((x) => /Download the sentence-reading/.test(x.textContent));
				if (!b) return false;
				b.click();
				return true;
			`);
			if (!clicked)
				return { pass: false, error: 'no download control found', before, console: console_ };

			// Poll for the model to be in use, allowing generous time for 98 MB plus a session start.
			// The decisive signal is the STAMP naming the model, not the probe changing: the probe
			// can change for other reasons, and the stamp is what says which analyzer produced it.
			const after = await until(
				'the model to become active, or an error to appear',
				async () => {
					const state = await tab.evaluate(`
						return {
							probe: document.querySelector('code.probe')?.textContent || '',
							problem: document.querySelector('.problem')?.textContent || '',
							stamp: [...document.querySelectorAll('dd')].map((d) => d.textContent).find((t) => /bert-ws|cedict/.test(t)) || '',
							progress: [...document.querySelectorAll('small')].map((s) => s.textContent).find((t) => / MB/.test(t)) || ''
						};
					`);
					if (state.problem) return state;
					// Progress to its own file: stdout carries the JSON result, and a check that
					// looks identical whether it is working or wedged is worth nothing.
					appendFileSync(
						'model-progress.log',
						`${new Date().toISOString()} ${state.progress || '(no progress yet)'} | stamp: ${state.stamp.slice(0, 60)}\n`
					);
					return /bert-ws/.test(state.stamp) ? state : null;
				},
				// 112 MB at the throughput actually observed here. The previous run timed out at
				// 500s with 80 MB already on disk -- not a failure, an impatient deadline.
				1500000,
				5000
			);
			return { pass: !after.problem, before, after, console: console_.slice(0, 6) };
		} catch (error) {
			return { pass: false, error: error.message, console: console_.slice(0, 8) };
		} finally {
			await tab.close();
		}
	},

	// SC-004 with the model on the device: a 5,000-character document must appear within 3 seconds.
	//
	// Only meaningful once the model has been downloaded, which is why run.mjs warms this with the
	// `model` scenario. Without it `activeAnalyzer()` is the dictionary anyway and the check would
	// pass while proving nothing -- the thing being tested is that import uses the fast fallback
	// *even when the slow model is available* (research.md R18).
	async bigimport() {
		const tab = await openTab('about:blank');
		try {
			await tab.goto('/diagnostics');
			const hasModel = await until('the diagnostics page to say which analyzer is in use', () =>
				tab.evaluate(
					`return [...document.querySelectorAll('dd')].map((d) => d.textContent).find((t) => /bert-ws|cedict/.test(t)) || null`
				)
			);
			// Reported rather than required. With the model on the device this is the strong check —
			// that import stays fast even when a slow analyzer is available. Without it, it still
			// establishes that importing and opening 4,999 characters is fast end to end in a real
			// browser, which is worth having on its own. What it cannot establish without the model
			// is the *absence of a branch* at import; that is guaranteed by there being no code path
			// there that consults the model, and by the unit tests around
			// `needsImmediateRederivation`. Say which one ran, in the result, rather than let a
			// green line be read as the stronger claim.
			const modelPresent = /bert-ws/.test(hasModel);

			await tab.goto('/add');
			await until('the paste box', () =>
				tab.evaluate('return !!document.querySelector("main textarea")')
			);

			// 4,999 code points: one under the limit, and the size the reader actually reported.
			const typed = await tab.evaluate(`
				const filler = '我读的时候词与词之间是分开的，而是我自己在脑子里分开的。看到一句话，我会先找出我认识的词。';
				let text = '';
				while ([...text].length < 4999) text += filler;
				text = [...text].slice(0, 4999).join('');
				const box = document.querySelector('main textarea');
				box.value = text;
				box.dispatchEvent(new Event('input', { bubbles: true }));
				return [...text].length;
			`);

			const before = await tab.evaluate(`return ${READ_LINKS}`);
			const startedSaving = Date.now();
			const clicked = await tab.evaluate(`
				const b = ${SAVE_BUTTON};
				if (!b || b.disabled) return false;
				b.click();
				return true;
			`);
			if (!clicked) return { pass: false, error: 'the Save button was missing or disabled', typed };

			await until(
				'the document to be saved',
				async () => ((await tab.evaluate(`return ${READ_LINKS}`)) > before ? true : null),
				60000,
				50
			);
			const importMs = Date.now() - startedSaving;

			// And opening it, which is the other half: showing a document that is now out of date
			// under the model must not pay for the upgrade either.
			const link = await tab.evaluate(`return ${READ_LINK}`);
			const startedOpening = Date.now();
			await tab.send('Page.navigate', { url: `${appOrigin}${link}` });
			const words = await until(
				'the reader to render words',
				async () => {
					const n = await tab.evaluate(
						'return document.querySelectorAll(".reading button.token").length'
					);
					return n > 0 ? n : null;
				},
				60000,
				50
			);
			const openMs = Date.now() - startedOpening;

			return {
				pass: importMs < 3000 && openMs < 3000,
				modelPresent,
				analyzerInUse: hasModel.trim().slice(0, 60),
				typed,
				importMs,
				openMs,
				words,
				budgetMs: 3000,
				note: modelPresent
					? 'the strong check: the model was on the device and import still used the fallback. The background sweep may be upgrading at the same time, which is realistic.'
					: 'WEAKER: the model was not on the device, so this measures the dictionary path only. Run the `model` scenario first (or drop --no-warm) for the check that matters.'
			};
		} finally {
			await tab.close();
		}
	},

	// Collect console output and uncaught exceptions during boot.
	async boot() {
		const tab = await openTab('about:blank');
		const messages = [];
		try {
			await tab.send('Runtime.enable');
			await tab.send('Log.enable');
			tab.onEvent((method, params) => {
				if (method === 'Runtime.exceptionThrown') {
					const d = params.exceptionDetails;
					messages.push(`EXCEPTION: ${d.exception?.description ?? d.text}`);
				}
				if (method === 'Runtime.consoleAPICalled') {
					messages.push(
						`console.${params.type}: ${params.args.map((a) => a.description ?? a.value).join(' ')}`
					);
				}
				if (method === 'Log.entryAdded') {
					messages.push(`log.${params.entry.level}: ${params.entry.text}`);
				}
			});
			await tab.goto('/');
			await until(
				'boot to settle',
				async () =>
					messages.length > 0 ||
					(await tab.evaluate('return document.querySelectorAll("button").length > 0')),
				12000
			);
			const body = await tab.evaluate('return document.body.innerText.slice(0, 300)');
			return { pass: true, messages, body };
		} catch (error) {
			return { pass: false, error: error.message, messages };
		} finally {
			await tab.close();
		}
	},

	// Reports what is actually on the page, so a failing selector is diagnosed rather than guessed at.
	// Issue #31: a document's own page. An import lands on it, with the library's figures, Play, the
	// Chinese switch and Delete; Play opens the player; a library entry opens the page, not the
	// player; switching Chinese there reopens the new document's page; Delete there empties the
	// entry. Needs make-fixtures.sh's fixture-video-again on the service at port 18765.
	// Continue where playback stopped, at the start of that line; within 30 s of the end, start over.
	// make-fixtures.sh's 45 s clip (fixture-media, a line every 3 s) on port 18765; about 30 s.
	// Spec 014: a hardcore session on lines 1–3 of the 45 s clip, every step, from the document
	// page; the part stops at its end and comes back; a drill with one Again; the records as the
	// contract says; a second session the same day finds those words already passed.
	async hardcore() {
		const tab = await openTab('about:blank');
		const clickText = (selector, text) =>
			tab.evaluate(`const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.textContent.trim().startsWith(${JSON.stringify(text)}));
				if (!el || el.disabled) return null; el.click(); return true;`);
		const onSession = () =>
			until(
				'the session page',
				() =>
					tab.evaluate(
						`${LATER} return location.pathname.includes('/hardcore/') && !document.querySelector('.loading') ? (document.querySelector('.subtitle')?.textContent.trim() ?? document.querySelector('.done h2')?.textContent.trim() ?? null) : null;`
					),
				30000,
				250
			);
		// Watch the part: play muted from where the player starts, until the part's end box.
		const watchPart = async (label) => {
			await until(`the ${label} button`, () => clickText('button', label), 20000, 250);
			await until(
				'the player at the part',
				() =>
					tab.evaluate(
						`const v = document.querySelector('video'); if (!location.pathname.includes('/read/') || !v || v.readyState < 1 || v.seeking) return null; v.muted = true; v.play(); return true;`
					),
				30000,
				250
			);
			const ended = await until(
				'the end of the part',
				() =>
					tab.evaluate(`if (!document.querySelector('.part-ended')) return null;
						const v = document.querySelector('video');
						return { at: v.currentTime, until: Number(new URLSearchParams(location.search).get('until')), paused: v.paused };`),
				40000,
				100
			);
			await tab.evaluate(`document.querySelector('.part-back').click(); return true;`);
			return ended;
		};
		try {
			await importFromTermux(tab, 'Test clip, 45 s');
			await until(
				'the document page',
				() =>
					tab.evaluate(
						`return location.pathname.includes('/document/') && document.querySelector('.shares') ? true : null;`
					),
				60000,
				250
			);
			await clickText('a', 'Hardcore');
			const setup = async (allSteps) => {
				await until(
					'the setup page',
					() => tab.evaluate(`return document.querySelector('.summary') ? true : null;`),
					30000,
					250
				);
				await tab.evaluate(`
					document.querySelector('input[value="range"]').click();
					await new Promise((r) => setTimeout(r, 50));
					const [from, to] = document.querySelectorAll('.range select');
					from.value = '0'; from.dispatchEvent(new Event('change'));
					to.value = '2'; to.dispatchEvent(new Event('change'));
					if (!${allSteps}) for (const box of document.querySelectorAll('fieldset input[type=checkbox]'))
						if (!box.parentElement.textContent.includes('Drill') && box.checked && !box.parentElement.textContent.includes('Cut')) box.click();
					return true;`);
				return until(
					'the word count',
					() =>
						tab.evaluate(
							`const m = document.querySelector('.summary')?.textContent.match(/(\\d+) words/); return m ? { n: Number(m[1]) } : null;`
						),
					10000,
					100
				).then((found) => found.n);
			};
			const words = await setup(true);
			await clickText('button', 'Start');
			const steps = [await onSession()];
			const previewLines = await until(
				'the preview lines',
				() =>
					tab.evaluate(
						`const n = document.querySelectorAll('.preview li').length; return n || null;`
					),
				10000,
				100
			);
			await clickText('button', 'Done');
			steps.push(await onSession());
			const first = await watchPart('Watch');
			steps.push(await onSession());
			// The drill: Again once on the first card, Good on every card after.
			let grades = 0;
			let again = false;
			for (let i = 0; i < 60; i++) {
				const state = await until(
					'a card or the next step',
					() =>
						tab.evaluate(`
							if (document.querySelector('.card .reveal')) { document.querySelector('.card .reveal').click(); return null; }
							if (document.querySelector('.card .grade') && !document.querySelector('.card .grade').disabled) return 'card';
							return document.querySelector('.subtitle')?.textContent.includes('Drill') ? null : 'next';`),
					20000,
					100
				);
				if (state === 'next') break;
				await clickText('.card .grade', again ? 'Good' : 'Again');
				again = true;
				grades++;
				await new Promise((r) => setTimeout(r, 150));
			}
			steps.push(await onSession());
			const after = await watchPart('Watch');
			steps.push(await onSession());

			await tab.goto('/diagnostics');
			const sittings = await until(
				'the recorded sessions',
				() =>
					tab.evaluate(`const s = [...document.querySelectorAll('details.sitting')];
						return s.length >= 3 ? s.map((d) => ({ summary: d.querySelector('summary').textContent.replace(/\\s+/g, ' ').trim(), items: [...d.querySelectorAll('.encounters li')].map((li) => li.textContent.replace(/\\s+/g, ' ').trim()) })) : null;`),
				20000,
				250
			);
			const hardcoreSitting = sittings.find((s) => s.summary.includes('· hardcore ·'));
			const reviews = hardcoreSitting?.items.filter((i) => i.startsWith('review')) ?? [];
			const stepRecords = hardcoreSitting?.items.filter((i) => i.startsWith('hardcore-step')) ?? [];
			const links = sittings.filter((s) => s.items.some((i) => i.startsWith('hardcore-watch')));

			// The same lines again, today, drill only: every word was passed.
			await tab.goto('/');
			await until(
				'the library entry',
				() =>
					tab.evaluate(`const a = [...document.querySelectorAll('.library.collection a')].find((a) => a.textContent.includes('45 s'));
					if (!a) return null; a.click(); return true;`),
				20000,
				250
			);
			await until('the Hardcore link', () => clickText('a', 'Hardcore'), 20000, 250);
			// Issue #46: the planner itself leaves out words passed today, so it offers none.
			const second = (await setup(false)) === 0;
			const near = (ended) => ended.paused && Math.abs(ended.at - ended.until) < 0.5;
			return {
				pass:
					words > 0 &&
					previewLines === 3 &&
					near(first) &&
					near(after) &&
					grades === words + 1 &&
					reviews.length === grades &&
					reviews.every((r) => r.includes('"hardcore"') && r.includes('"line"')) &&
					stepRecords.length === 8 &&
					links.length === 2 &&
					second === true &&
					steps.at(-1) === 'Session done.',
				words,
				previewLines,
				steps,
				first,
				after,
				grades,
				reviews: reviews.length,
				stepRecords: stepRecords.length,
				links: links.length,
				second
			};
		} finally {
			await tab.close();
		}
	},

	// Editing lines by hand (ADR-0050), on the human English fixture at phone width: a long press
	// on a word opens the editor and does not look the word up; the Chinese is split at the cursor;
	// a line's English made to start at a word above, end at a word below, and end at its own;
	// the timing shifted and undone; after a reload the edits
	// are still there and the English menu says "Edited by you". Screenshot /tmp/reader-line-editor.png.
	// 2026-11-08: a video document whose video is gone but whose sound is kept offers "Download the
	// video again"; while it waits, the library does not offer that video's download as new; once
	// Termux has the bundle, the video goes into the same document. Fixtures `fixture-video-*`
	// (id fixtureVideo1). The button itself is not pressed: it would run termux-url-opener.
	async videoagain() {
		const tab = await openTab('about:blank');
		const folder = `const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('media')).getDirectoryHandle(String(ID));
			const read = async (n) => { try { return await (await dir.getFileHandle(n)).getFile(); } catch { return null; } };
			const write = async (n, b) => { const w = await (await dir.getFileHandle(n, { create: true })).createWritable(); await w.write(b); await w.close(); };`;
		const listed = (
			title
		) => `const items = [...document.querySelectorAll('.fresh li')]; if (!items.length) return null;
			return items.some((li) => li.textContent.includes(${JSON.stringify(title)})) ? 'shown' : 'hidden';`;
		try {
			await importFromTermux(tab, 'Test clip, one video');
			const id = await until(
				'the reader',
				() =>
					tab.evaluate(
						`${PLAY} const ask = [...document.querySelectorAll('[role=dialog] button')].find((b) => b.textContent.trim() === 'Import'); if (ask) { ask.click(); return null; }
						if (!location.pathname.includes('/read/')) return null;
						return location.pathname.split('/').pop();`
					),
				60000,
				250
			);
			const inside = (body) => tab.evaluate(folder.replace('ID', id) + body);
			// The video lost, its sound kept: as the documents restored after the 2026-11-04 wipe.
			await tab.goto('/');
			await inside(
				`const video = await read('media.mp4'); await write('sound-only.m4a', video); await dir.removeEntry('media.mp4'); return true;`
			);
			await tab.goto(`/document/${id}`);
			const offered = await until(
				'the offer to download the video again',
				() =>
					tab.evaluate(`const s = document.querySelector('section[aria-label="The video"]'); if (!s) return null;
						return { text: s.textContent.replace(/\\s+/g, ' ').trim(), play: !!document.querySelector('a.play') };`),
				30000,
				250
			);
			await tab.goto('/');
			const shownBefore = await until(
				'New from Termux',
				() => tab.evaluate(listed('Test clip, one video (again)')),
				30000,
				250
			);
			// As askForVideo leaves it once Termux took the download.
			await inside(
				`const meta = JSON.parse(await (await read('meta.json')).text()); meta.redownload = new Date().toISOString(); await write('meta.json', new Blob([JSON.stringify(meta)])); return true;`
			);
			await tab.goto('/');
			await new Promise((r) => setTimeout(r, 1500));
			const shownWaiting = await until(
				'New from Termux',
				() => tab.evaluate(listed('Test clip, one video (again)')),
				30000,
				250
			);
			await tab.goto(`/document/${id}`);
			const attached = await until(
				'the video back in the document',
				() =>
					inside(`if (document.querySelector('section[aria-label="The video"]')) return null;
						const video = await read('media.mp4'); if (!video) return null;
						const meta = JSON.parse(await (await read('meta.json')).text());
						return { video: video.size, sound: (await read('sound-only.m4a'))?.size ?? 0, job: meta.job, waiting: 'redownload' in meta, id: meta.id };`),
				30000,
				250
			);
			return {
				pass:
					/Only the sound of this video is on the phone/.test(offered.text) &&
					/Download the video again/.test(offered.text) &&
					offered.play &&
					shownBefore === 'shown' &&
					shownWaiting === 'hidden' &&
					attached.video > 0 &&
					attached.sound > 0 &&
					!attached.waiting &&
					/^fixture-video-/.test(attached.job),
				offered,
				shownBefore,
				shownWaiting,
				attached
			};
		} finally {
			await tab.close();
		}
	},

	async lineeditor() {
		const tab = await openTab('about:blank');
		const plain = `(p) => [...p.querySelectorAll('.token')].map((t) => { const c = t.cloneNode(true); c.querySelectorAll('rt').forEach((r) => r.remove()); return c.textContent; }).join('')`;
		const state = `const lines = [...document.querySelectorAll('.lines p')];
			return { count: Number(/of (\\d+) lines/.exec(document.querySelector('.all-english small')?.textContent ?? '')?.[1]), total: document.querySelector('.all-english small')?.textContent ?? '',
				chinese: lines.slice(0, 4).map(${plain}), english: lines.slice(0, 4).map((p) => p.querySelector('.english')?.textContent ?? ''),
				editor: document.querySelector('.editor strong')?.textContent ?? null, amount: document.querySelector('.editor .amount')?.textContent ?? null,
				dialogs: document.querySelectorAll('[role=dialog]').length };`;
		const editorButton = (label, nth = 0) =>
			tab.evaluate(
				`const b = [...document.querySelectorAll('.editor button')].filter((b) => b.textContent.trim() === ${JSON.stringify(label)})[${nth}]; if (!b || b.disabled) return false; b.click(); return true;`
			);
		const settle = () => new Promise((r) => setTimeout(r, 400));
		const longPress = async (line) => {
			const at = await tab.evaluate(
				`const t = document.querySelector('#line-${line} .token'); t.scrollIntoView({ block: 'center' }); const r = t.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`
			);
			await tab.send('Input.dispatchMouseEvent', {
				type: 'mousePressed',
				x: at.x,
				y: at.y,
				button: 'left',
				clickCount: 1
			});
			await new Promise((r) => setTimeout(r, 800));
			await tab.send('Input.dispatchMouseEvent', {
				type: 'mouseReleased',
				x: at.x,
				y: at.y,
				button: 'left',
				clickCount: 1
			});
			await settle();
		};
		try {
			await importFromTermux(tab, 'Test clip, human English');
			await tab.evaluate(ALL_LINES);
			await tab.send('Emulation.setDeviceMetricsOverride', {
				width: 390,
				height: 844,
				deviceScaleFactor: 2,
				mobile: true
			});
			await until('the subtitle question', () =>
				tab.evaluate(
					`const b = [...document.querySelectorAll('[role=dialog] button')].find((b) => b.textContent.trim() === 'Import'); if (!b) return null; b.click(); return true;`
				)
			);
			const before = await until(
				'the lines with their English',
				() =>
					tab.evaluate(`${PLAY} if (!location.pathname.includes('/read/')) return null;
						const all = document.querySelector('.all-english input'); if (!all) return null; if (!all.checked) all.click();
						const first = document.querySelector('#line-0 .english')?.textContent; if (!first) return null; ${state}`),
				60000,
				250
			);
			await longPress(0);
			const opened = await tab.evaluate(state);
			await tab.send('Page.captureScreenshot', { format: 'png' }).then(async ({ data }) => {
				const { writeFile } = await import('node:fs/promises');
				await writeFile('/tmp/reader-line-editor.png', Buffer.from(data, 'base64'));
			});
			await editorButton('✂ Split', 0);
			await settle();
			const split = await tab.evaluate(state);
			// English by tapping words (2026-11-10). Shown lines now: 0 and 1 the split line 1
			// ("Human English for line 1" over both), 2 without English, 3 "… for lines 2 and 3".
			const near = (line, k) =>
				tab.evaluate(
					`const n = [...document.querySelectorAll('.editor .near')].find((n) => n.querySelector('.near-chinese')?.getAttribute('aria-label') === 'Edit line ${line}'); const w = n?.querySelectorAll('.word')[${k}]; if (!w) return false; w.click(); return true;`
				);
			const own = (k) =>
				tab.evaluate(
					`const w = document.querySelectorAll('.editor .current .word')[${k}]; if (!w) return false; w.click(); return true;`
				);
			await tab.evaluate(
				`document.querySelector('.editor .near-chinese[aria-label="Edit line 2"]').click(); return true;`
			);
			await settle();
			// Line 2 starts at "line", a word of line 1 above it.
			await near(1, 3);
			await settle();
			const started = await tab.evaluate(state);
			// Line 2 ends at "English", a word of line 4 below it: line 3 passed over stays empty.
			await near(4, 1);
			await settle();
			const ended = await tab.evaluate(state);
			// Line 2's own "Human": End here, so "English" goes to line 3.
			await own(2);
			await settle();
			await editorButton('End here ⇥');
			await settle();
			const moved = await tab.evaluate(state);
			await editorButton('+1 s');
			await settle();
			const shifted = await tab.evaluate(state);
			await editorButton('↶ Undo');
			await settle();
			const undone = await tab.evaluate(state);
			const path = await tab.evaluate(
				'return location.pathname.replace(/^\\/language-reader/, "")'
			);
			await tab.goto(path);
			const reloaded = await until(
				'the edited lines after a reload',
				() =>
					tab.evaluate(`const all = document.querySelector('.all-english input'); if (!all) return null; if (!all.checked) all.click();
						if (!document.querySelector('#line-0')) return null; const menu = [...document.querySelectorAll('select')].find((s) => [...s.options].some((o) => o.value === 'edited'));
						const id = location.pathname.split('/').pop(); const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('media')).getDirectoryHandle(id);
						const kept = JSON.parse(await (await (await dir.getFileHandle('layout.json')).getFile()).text());
						const out = (() => { ${state} })(); return { ...out, menu: menu?.value ?? null, kept };`),
				30000,
				250
			);
			return {
				pass:
					opened.editor === `Line 1 of ${before.count}` &&
					opened.dialogs === 0 &&
					split.count === before.count + 1 &&
					split.chinese[0] + split.chinese[1] === before.chinese[0] &&
					split.chinese[2] === before.chinese[1] &&
					started.editor === `Line 2 of ${split.count}` &&
					started.english[0] === 'Human English for' &&
					started.english[1] === 'line 1' &&
					ended.english[1] === 'line 1 Human English' &&
					ended.english[2] === '' &&
					ended.english[3] === 'for lines 2 and 3' &&
					moved.english[1] === 'line 1 Human' &&
					moved.english[2] === 'English' &&
					moved.english[3] === 'for lines 2 and 3' &&
					shifted.amount === '+1.0 s' &&
					undone.amount === '±0.0 s' &&
					reloaded.count === split.count &&
					JSON.stringify(reloaded.english) === JSON.stringify(moved.english) &&
					reloaded.menu === 'edited',
				before,
				opened,
				split,
				started,
				ended,
				moved,
				shifted,
				undone,
				reloaded
			};
		} finally {
			await tab.close();
		}
	},

	async resume() {
		const tab = await openTab('about:blank');
		const pageInfo = `if (!location.pathname.includes('/document/') || !document.querySelector('.shares')) return null;
			return { play: document.querySelector('a.play')?.textContent.trim(), again: [...document.querySelectorAll('a')].some((a) => a.textContent.trim() === 'Start from the beginning') };`;
		const startedAt = async () =>
			(
				await until(
					'the player at its start',
					() =>
						tab.evaluate(
							`const v = document.querySelector('video'); return location.pathname.includes('/read/') && v?.readyState >= 1 && !v.seeking ? { at: v.currentTime } : null;`
						),
					30000,
					250
				)
			).at;
		const play = async (from, seconds) => {
			await tab.evaluate(`const v = document.querySelector('video'); v.muted = true; v.currentTime = ${from};
				await new Promise((r) => v.addEventListener('seeked', r, { once: true })); await v.play(); window.playSince = Date.now(); return true;`);
			await until(
				`${seconds} s of playing`,
				() => tab.evaluate(`return Date.now() - window.playSince >= ${seconds * 1000}`),
				20000,
				250
			);
			return tab.evaluate(
				`const v = document.querySelector('video'); v.pause(); return v.currentTime;`
			);
		};
		// Back to the library, then the video's page, as a reader comes back to it later.
		const reopen = async (label) => {
			await tab.evaluate(`document.querySelector('.back-to-videos').click(); return true;`);
			await until(
				'the library entry',
				() =>
					tab.evaluate(`const a = [...document.querySelectorAll('.library.collection a')].find((a) => a.textContent.includes('45 s'));
					if (!a) return null; a.click(); return true;`),
				20000,
				250
			);
			// The resume point loads after the page, so wait for the label it should give.
			return until(
				`the page offering ${label}`,
				async () => {
					const info = await tab.evaluate(pageInfo);
					return info?.play === label ? info : null;
				},
				20000,
				250
			);
		};
		const click = (text) =>
			tab.evaluate(
				`[...document.querySelectorAll('a')].find((a) => a.textContent.trim() === ${JSON.stringify(text)}).click(); return true;`
			);
		try {
			await importFromTermux(tab, 'Test clip, 45 s');
			const first = await until('the new document page', () => tab.evaluate(pageInfo), 60000, 250);
			await tab.evaluate(`document.querySelector('a.play').click(); return true;`);
			const firstStart = await startedAt();
			const stopped = await play(7, 4);
			const halfway = await reopen('Continue watching');
			await click('Continue watching');
			const continued = await startedAt();
			await reopen('Continue watching');
			await click('Start from the beginning');
			const fromStart = await startedAt();
			const nearEnd = await play(36, 3);
			const finished = await reopen('Watch again');
			await tab.evaluate(`document.querySelector('a.play').click(); return true;`);
			const again = await startedAt();
			return {
				pass:
					first.play === 'Play' &&
					!first.again &&
					firstStart === 0 &&
					halfway.play === 'Continue watching' &&
					halfway.again &&
					Math.abs(continued - 9) < 0.1 &&
					fromStart === 0 &&
					finished.play === 'Watch again' &&
					!finished.again &&
					again === 0,
				first,
				firstStart,
				stopped,
				halfway,
				continued,
				fromStart,
				nearEnd,
				finished,
				again
			};
		} finally {
			await tab.close();
		}
	},

	async documentpage() {
		const tab = await openTab('about:blank');
		const onPage = `if (!location.pathname.includes('/document/')) return null;
			const select = [...document.querySelectorAll('.english-choice label')].find((l) => l.textContent.trim().startsWith('Chinese'))?.querySelector('select');
			if (!document.querySelector('.shares')) return null;
			return { path: location.pathname, title: document.querySelector('.document-title')?.textContent, meta: document.querySelector('.meta')?.textContent.replace(/\\s+/g, ' ').trim(), counts: document.querySelector('.counts')?.textContent.replace(/\\s+/g, ' ').trim() ?? null, play: document.querySelector('a.play')?.textContent.trim(), chinese: select ? [...select.options].map((o) => o.value + (o.selected ? '*' : '')) : [], delete: [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Delete this document') };`;
		try {
			await tab.send('Emulation.setDeviceMetricsOverride', {
				width: 390,
				height: 844,
				deviceScaleFactor: 1,
				mobile: true
			});
			await importFromTermux(tab, 'Test clip, one video (again)');
			const page = await until('the new document page', () => tab.evaluate(onPage), 60000, 250);
			const { writeFileSync } = await import('node:fs');
			const shot = await tab.send('Page.captureScreenshot', { format: 'png' });
			writeFileSync('/tmp/reader-document-page.png', Buffer.from(shot.data, 'base64'));
			page.width = await tab.evaluate(
				`return { body: document.documentElement.scrollWidth, viewport: innerWidth }`
			);
			await tab.evaluate(`document.querySelector('a.play').click(); return true;`);
			const played = await until(
				'the player',
				() =>
					tab.evaluate(
						`return location.pathname.includes('/read/') && document.querySelector('video')?.duration > 0 ? location.pathname : null;`
					),
				30000,
				250
			);
			await tab.evaluate(`document.querySelector('.back-to-videos').click(); return true;`);
			await until(
				'the library entry',
				() =>
					tab.evaluate(`const a = [...document.querySelectorAll('.library.collection a')].find((a) => a.textContent.includes('one video'));
					if (!a) return null; a.click(); return true;`),
				20000,
				250
			);
			const fromLibrary = await until('the page again', () => tab.evaluate(onPage), 20000, 250);

			const other = page.chinese.find((value) => !value.endsWith('*'));
			await tab.evaluate(`const select = [...document.querySelectorAll('.english-choice label')].find((l) => l.textContent.trim().startsWith('Chinese')).querySelector('select');
				select.value = ${JSON.stringify(other)}; select.dispatchEvent(new Event('change', { bubbles: true })); return true;`);
			const switched = await until(
				'the switched document page',
				() =>
					tab.evaluate(
						onPage.replace(
							'return {',
							`if (location.pathname === ${JSON.stringify(page.path)}) return null; return {`
						)
					),
				30000,
				250
			);

			await tab.evaluate(`window.confirm = () => true;
				[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Delete this document').click(); return true;`);
			const afterDelete = await until(
				'the library after Delete',
				() =>
					tab.evaluate(`if (location.pathname.includes('/document/') || !document.querySelector('h1') || document.querySelector('p.loading')) return null;
					return { path: location.pathname, listed: [...document.querySelectorAll('.library.collection a')].some((a) => a.textContent.includes('one video')) };`),
				20000,
				250
			);
			return {
				pass:
					page.title.includes('one video') &&
					page.meta.includes('characters') &&
					page.meta.includes('new') &&
					page.play === 'Play' &&
					page.chinese.length === 2 &&
					page.delete &&
					page.width.body <= page.width.viewport &&
					played.endsWith(page.path.split('/').pop()) &&
					fromLibrary.path === page.path &&
					switched.path !== page.path &&
					switched.chinese.includes(`${other}*`) &&
					!afterDelete.listed,
				page,
				played,
				fromLibrary,
				switched,
				afterDelete
			};
		} finally {
			await tab.close();
		}
	},

	// Issue #28: a download that fetched nothing shows under New from Termux as failed, with its
	// reason and the address shared, and ✕ dismisses it for good. Needs make-fixtures.sh's
	// fixture-failed on the service at port 18765.
	async faileddownload() {
		const tab = await openTab('about:blank');
		const entry = `return [...document.querySelectorAll('.fresh li')].find((li) => li.textContent.includes('fixtureFailed'))`;
		try {
			await tab.send('Storage.clearDataForOrigin', { origin: appOrigin, storageTypes: 'all' });
			await tab.goto('/');
			const shown = await until(
				'the failed download under New from Termux',
				() => tab.evaluate(`const li = (() => { ${entry} })(); return li ? li.innerText : null;`),
				30000,
				250
			);
			await tab.evaluate(
				`(() => { ${entry} })().querySelector('button.dismiss').click(); return true;`
			);
			await until(
				'it to go',
				() => tab.evaluate(`return (() => { ${entry} })() ? null : true;`),
				10000,
				250
			);
			await tab.goto('/');
			await until('New from Termux to load again', () =>
				tab.evaluate(`return document.querySelector('.fresh li') ? true : null;`)
			);
			const back = await tab.evaluate(`return !!(() => { ${entry} })();`);
			return {
				pass: shown.includes('Download failed') && shown.includes('Video unavailable') && !back,
				shown,
				offeredAgainAfterReload: back
			};
		} finally {
			await tab.close();
		}
	},

	async probe() {
		const tab = await openTab('about:blank');
		try {
			await tab.goto('/');
			await until('any button', () =>
				tab.evaluate('return document.querySelectorAll("button").length > 0')
			);
			const seen = await tab.evaluate(`
				return {
					buttons: [...document.querySelectorAll('button')].map((b) => ({
						text: b.textContent.trim().slice(0, 40),
						disabled: b.disabled,
						inMain: !!b.closest('main')
					})),
					links: [...document.querySelectorAll('a')].map((a) => a.getAttribute('href')),
					bodyText: document.body.innerText.slice(0, 400)
				};
			`);
			return { pass: true, ...seen };
		} finally {
			await tab.close();
		}
	},

	// Real segmentation is visible in the reader, and the words are words.
	async words() {
		const tab = await openTab('about:blank');
		try {
			await tab.goto('/add');
			await until('textarea', () => tab.evaluate('return !!document.querySelector("textarea")'));

			await tab.evaluate(`
				const area = document.querySelector('textarea');
				area.value = '我在中国学习中文。他骑自行车去上班。';
				area.dispatchEvent(new Event('input', { bubbles: true }));
				return true;
			`);

			await until('save enabled', () => tab.evaluate(`return ${SAVE_BUTTON}?.disabled === false;`));
			await tab.evaluate(`${SAVE_BUTTON}.click(); return true;`);

			const link = await until('document listed', () =>
				tab.evaluate(`return ${READ_LINK} ?? null;`)
			);

			await tab.send('Page.navigate', { url: `${appOrigin}${link}` });
			await until('reader rendered', () =>
				tab.evaluate('return document.querySelectorAll(".reading button.token").length > 0')
			);

			const observed = await tab.evaluate(`
				const words = [...document.querySelectorAll('.reading button.token')].map((b) => b.textContent);
				const subtitle = document.querySelector('p.subtitle')?.textContent ?? '';
				const gap = getComputedStyle(document.querySelector('.reading button.token')).marginRight;
				return { words, subtitle, gap };
			`);

			const multi = observed.words.filter((w) => [...w].length > 1);
			// A multi-character word exists, the boundary gap is actually applied, and the stamp is
			// a fingerprint rather than the placeholder's "v1".
			// Whichever analyzer ships, it must name itself and must not be the placeholder.
			const stamped =
				/Segmented by \S+/.test(observed.subtitle) && !/character-splitter/.test(observed.subtitle);
			const gapApplied = parseFloat(observed.gap) > 0;
			return {
				pass: multi.length > 0 && stamped && gapApplied,
				words: observed.words.join(' | '),
				multiCharacterWords: multi,
				subtitle: observed.subtitle,
				wordGap: observed.gap
			};
		} finally {
			await tab.close();
		}
	},

	// The service worker takes control and the manifest is real. True installability is the phone.
	async shell() {
		const tab = await openTab('about:blank');
		try {
			await tab.goto('/');
			const controlled = await until('service worker controlling', () =>
				tab.evaluate(`
					const reg = await navigator.serviceWorker.getRegistration();
					return !!(reg && navigator.serviceWorker.controller);
				`)
			);
			const manifest = await tab.evaluate(`
				const res = await fetch('${BASE}/manifest.webmanifest');
				const m = await res.json();
				return { ok: res.ok, name: m.name, icons: (m.icons ?? []).length, start: m.start_url, display: m.display };
			`);
			const precached = await tab.evaluate(`
				const res = await fetch('${BASE}/precache.json');
				return (await res.json()).length;
			`);
			// Spec 008: the worker supplies cross-origin isolation, so a load it serves is isolated.
			// The first load is not (nothing reloads it, per firstload); the next one is.
			await tab.goto('/');
			const isolated = await until('cross-origin isolated once served by the worker', () =>
				tab.evaluate('return self.crossOriginIsolated === true || null')
			);
			// 2026-10-06: a worker became active with its precache emptied (another worker's sweep).
			// Every deep link then failed with ERR_FAILED, online too. Empty it here and open one.
			const emptied = await tab.evaluate(`
				let removed = 0;
				for (const name of await caches.keys()) {
					if (!/^language-reader-\\d+$/.test(name)) continue;
					const cache = await caches.open(name);
					for (const request of await cache.keys()) removed += (await cache.delete(request)) ? 1 : 0;
				}
				return removed;
			`);
			await tab.goto('/cards');
			const deepLink = await until(
				'a deep link to open with an empty precache',
				() => tab.evaluate(`return document.querySelector('nav.tabs') ? location.pathname : null`),
				20000,
				250
			).catch(() => 'failed');
			return {
				pass:
					!!controlled &&
					manifest.ok &&
					manifest.icons > 0 &&
					isolated === true &&
					emptied > 0 &&
					deepLink.endsWith('/cards'),
				controlled,
				isolated,
				manifest,
				precached,
				emptied,
				deepLink
			};
		} finally {
			await tab.close();
		}
	},

	// Reading with the server stopped. The server must already be down when this runs:
	// Network.emulateNetworkConditions does not apply to a service worker's own fetches.
	async offline() {
		const tab = await openTab('about:blank');
		try {
			await tab.goto('/texts');
			const link = await until('library rendered', () =>
				tab.evaluate(`return ${READ_LINK} ?? null;`)
			);
			await tab.send('Page.navigate', { url: `${appOrigin}${link}` });
			const words = await until('reader rendered offline', () =>
				tab.evaluate('return document.querySelectorAll(".reading button.token").length')
			);
			return { pass: words > 0, wordsRendered: words };
		} finally {
			await tab.close();
		}
	},

	// A second copy must not accept a change it cannot keep.
	//
	// The notice appears when a change is *attempted*, not when a second copy merely opens: slice 1
	// decided the check happens inside the action, so a change is performed or refused immediately
	// rather than held in hope. So this scenario has to actually try to save.
	// A first visit must not reload itself. Found while chasing `readonly`, which kept failing
	// because the reload landed on the click it was making (T093).
	async firstload() {
		const tab = await openTab('about:blank');
		try {
			await tab.goto('/add');
			await until('the paste box to render', () =>
				tab.evaluate('return !!document.querySelector("textarea");')
			);

			// A value on `window` survives anything except a new document. Cheaper and more direct
			// than watching navigation events, and it cannot be confused by SPA routing.
			await tab.evaluate('window.__stillHere = true; return true;');

			const deadline = Date.now() + 20000;
			let reloadedAfterMs = null;
			const started = Date.now();
			while (Date.now() < deadline) {
				const state = await tab.evaluate(`
					return {
						stillHere: window.__stillHere === true,
						controlled: !!navigator.serviceWorker.controller,
						navigation: performance.getEntriesByType('navigation')[0]?.type ?? null
					};
				`);
				if (!state.stillHere) {
					reloadedAfterMs = Date.now() - started;
					return {
						pass: false,
						error: 'the page reloaded itself on a first visit',
						reloadedAfterMs,
						navigation: state.navigation,
						controlled: state.controlled,
						note: 'anything the reader had typed at that moment is gone'
					};
				}
				if (state.controlled) {
					// Controlled without having reloaded: give it a moment to prove it stays put,
					// because the reload would happen on the controllerchange we just saw.
					await new Promise((resolve) => setTimeout(resolve, 1500));
					const after = await tab.evaluate('return window.__stillHere === true;');
					return {
						pass: after,
						controlled: true,
						waitedForControlMs: Date.now() - started,
						note: after
							? 'the worker took control and the page stayed put'
							: 'the page reloaded just after the worker took control'
					};
				}
				await new Promise((resolve) => setTimeout(resolve, 200));
			}

			return { pass: false, error: 'the worker never took control within 20 s' };
		} finally {
			await tab.close();
		}
	},

	async readonly() {
		const first = await openTab('about:blank');
		const second = await openTab('about:blank');
		const console_ = [];
		try {
			await first.send('Runtime.enable');
			await first.send('Log.enable');
			first.onEvent((method, params) => {
				if (method === 'Runtime.exceptionThrown')
					console_.push(
						'EXC: ' +
							(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text)
					);
				if (method === 'Log.entryAdded' && params.entry.level === 'error')
					console_.push('ERR: ' + params.entry.text);
			});

			await first.goto('/add');
			await until('first copy ready', () =>
				first.evaluate(`return ${SAVE_BUTTON} ? true : false;`)
			);

			await second.goto('/texts');
			// Wait for the foreground copy to have actually TOUCHED storage, not merely rendered.
			// `session()` is lazy, so a copy that has only painted its controls has not yet asked
			// for the lease — and attempting the save before then would test nothing but a race.
			// "Opening your library…" disappearing is the observable end of that acquisition.
			await until('foreground copy to have acquired storage', () =>
				second.evaluate(
					'return !document.body.innerText.includes("Opening your library") && !!document.querySelector("main h1");'
				)
			);

			// The first tab is now in the background, so the visible copy is the second one. Attempt
			// a save in the BACKGROUND copy, which is the one that should not hold storage.
			const before = await first.evaluate(`return ${READ_LINKS};`);

			await first.evaluate(`
				const area = document.querySelector('textarea');
				area.value = '这是第二个窗口写的。';
				area.dispatchEvent(new Event('input', { bubbles: true }));
				return true;
			`);
			await until('save enabled in background copy', () =>
				first.evaluate(`return ${SAVE_BUTTON}?.disabled === false;`)
			);
			await first.evaluate(`${SAVE_BUTTON}.click(); return true;`);

			// Poll for either outcome — refused, or accepted — rather than only for the one being
			// hoped for. A harness that can only observe failure cannot tell a regression from an
			// artefact of headless visibility handling.
			//
			// And when NEITHER happens, say what was on the page instead of timing out with
			// nothing. This scenario spent a whole debugging session reporting `last: null`, which
			// is the least informative thing it could have said: the page had been read
			// successfully every time and simply showed neither outcome, and none of the three
			// candidate explanations could be told apart from outside.
			const readState = () =>
				first.evaluate(`
					const refusal = document.body.innerText.match(/cannot save right now|will not let the app store/i);
					return {
						refusal: refusal ? refusal[0] : null,
						documents: ${READ_LINKS},
						visibility: document.visibilityState,
						saveDisabled: ${SAVE_BUTTON}?.disabled ?? null,
						saveLabel: ${SAVE_BUTTON}?.textContent?.trim() ?? null,
						text: document.body.innerText.replace(/[\\s]+/g, ' ').slice(0, 500)
					};
				`);

			// Either it refused, or a NEW document appeared. Counting from a baseline taken just
			// before the click, because earlier scenarios already saved documents and "a /read/
			// link exists" was therefore true before this scenario began.
			const settled = (state) => state.refusal || state.documents > before;

			let outcome = await readState();
			const deadline = Date.now() + 15000;
			while (!settled(outcome) && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 200));
				outcome = await readState();
			}

			if (!settled(outcome)) {
				// Ask the copy that CAN read storage whether anything was written. The background
				// copy's own library list is not evidence either way: it renders nothing at all
				// while its `loading` flag is set, so a save that succeeded and a save that never
				// happened look identical from there. This is the measurement that separates them.
				await second.goto('/');
				const foregroundDocuments = await until(
					'the foreground copy to list its library',
					() =>
						second
							.evaluate(
								`return document.body.innerText.includes("Opening your library") ? null : ${READ_LINKS};`
							)
							.then((count) => (count === null ? null : { count })),
					20000
				);

				return {
					pass: false,
					error: 'the background copy neither refused nor accepted within 15 s',
					observed: outcome,
					documentsBefore: before,
					documentsInStorage: foregroundDocuments.count,
					foregroundVisibility: await second.evaluate('return document.visibilityState'),
					console: console_
				};
			}

			const visibilities = {
				background: outcome.visibility,
				foreground: await second.evaluate('return document.visibilityState')
			};

			return {
				pass: !!outcome.refusal,
				refusal: outcome.refusal,
				visibilities,
				note: outcome.refusal
					? 'the copy without the lease refused, as slice 1 requires'
					: 'the background copy accepted the change — check whether headless reports both tabs visible, which would mean it legitimately held the lease',
				console: console_.slice(0, 8)
			};
		} finally {
			await first.close();
			await second.close();
		}
	}
};

if (!scenarios[scenario]) {
	console.error(`unknown scenario "${scenario}". known: ${Object.keys(scenarios).join(', ')}`);
	process.exit(2);
}

try {
	const result = await scenarios[scenario]();
	console.log(JSON.stringify({ scenario, ...result }, null, 2));
	process.exit(result.pass ? 0 : 1);
} catch (error) {
	console.log(JSON.stringify({ scenario, pass: false, error: error.message }, null, 2));
	process.exit(1);
}
