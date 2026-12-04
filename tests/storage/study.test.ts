import { expect, it } from 'vitest';
import { Repository } from '../../src/lib/storage/repository';
import { Recorder } from '../../src/lib/ui/recorder';
import { freshDatabase } from './support';
import { buildHistory } from '../backup/support';
import { queryRows } from '../../src/lib/storage/db';
import { seal, open } from '../../src/lib/backup/format';
import { answerEncounters } from '../../src/lib/domain/encounter';
import { studyStreak, studyWeek, type StudyEvent, type VideoWay } from '../../src/lib/domain/study';

it('measures listening time at playback speed and never credits a seek', async () => {
	const events: Parameters<Repository['recordEncounters']>[1] = [];
	let clock = Date.parse('2026-09-30T10:00:00Z');
	const recorder = new Recorder(
		{
			startSession: async () => 1,
			recordEncounters: async (_id, batch) => {
				events.push(...batch);
			}
		},
		1,
		'media',
		[[0, 2]],
		() => clock
	);
	for (let ms = 0; ms <= 6000; ms += 250) {
		recorder.playing(0, { mediaMs: ms, speed: 2, textVisible: false });
		clock += 125;
	}
	recorder.paused();
	recorder.seek(6000, 100000);
	clock += 30000;
	await recorder.close();
	expect(
		events
			.filter((e) => e.kind === 'study-time')
			.reduce((n, e) => n + Number(e.detail?.durationMs), 0)
		// 3 s played at 2×, and the 30 s paused (within IDLE_MS); not the 94 s the seek jumped.
	).toBe(3000 + 30000);
});

it('does not lose milliseconds between clock reads at the daily threshold', async () => {
	let clock = Date.parse('2026-09-30T10:00:00Z');
	const events: Parameters<Repository['recordEncounters']>[1] = [];
	const recorder = new Recorder(
		{
			startSession: async () => 1,
			recordEncounters: async (_id, batch) => {
				events.push(...batch);
			}
		},
		1,
		'reading',
		[],
		() => clock++
	);
	recorder.read(0, 2);
	for (let i = 0; i < 14; i++) {
		clock += 5000;
		await recorder.flush();
	}
	await recorder.close();
	expect(
		events
			.filter((e) => e.kind === 'study-time')
			.reduce((n, e) => n + Number(e.detail?.durationMs), 0)
	).toBe(60000);
});

it('keeps feedback across reopen, appends corrections, excludes withdrawals and rewards honest failures', async () => {
	const db = await freshDatabase();
	try {
		let repo = new Repository(db);
		const [id] = await buildHistory(repo, ['你好'], []);
		const session = repo.startSession(id, 'reading');
		const at = '2026-09-30T10:00:00Z';
		repo.recordEncounters(session, [
			{ kind: 'study-time', at, detail: { durationMs: 60000 } },
			{ kind: 'session-end', at }
		]);
		repo = new Repository(db);
		let overview = repo.studyOverview('Europe/Brussels', new Date(at));
		expect(overview.recent[0]).toMatchObject({ id: session, answered: false, activityMs: 60000 });
		expect(overview.week.completed).toBe(1);
		for (const answer of ['all', 'some', null])
			repo.recordEncounters(session, [{ kind: 'attention', at, detail: { answer } }]);
		overview = repo.studyOverview('Europe/Brussels', new Date(at));
		expect(overview.recent[0]).toMatchObject({ answered: true, answer: null });
		expect(queryRows(db, "SELECT * FROM encounter WHERE kind='attention'")).toHaveLength(3);
		const restoredDb = await freshDatabase();
		try {
			const copy = repo.exportBody('test', at);
			const restored = new Repository(restoredDb);
			restored.restoreCopy(await open(JSON.stringify(await seal(copy))));
			expect(restored.exportBody('test', at)).toEqual(copy);
			expect(restored.studyOverview('Europe/Brussels', new Date(at)).week.completed).toBe(1);
		} finally {
			restoredDb.close();
		}
		repo.withdrawSession(session, 'test');
		expect(repo.studyOverview('Europe/Brussels', new Date(at)).week.completed).toBe(0);
		expect(repo.studySessions()).toHaveLength(0);
		const word = repo.getDocument(id).tokens.find((t) => t.isWord)!;
		for (let n = 0; n < 5; n++) repo.recordReview(word.lexemeId!, 1, undefined, at);
		expect(repo.studyOverview('Europe/Brussels', new Date(at)).week.completed).toBe(1);
	} finally {
		db.close();
	}
});

it('derives the streak from the whole history, not the last few days (#38)', async () => {
	const db = await freshDatabase();
	try {
		const repo = new Repository(db);
		const [id] = await buildHistory(repo, ['你好'], []);
		const session = repo.startSession(id, 'reading');
		// Five study days in the week of 21 September, three weeks before "now".
		repo.recordEncounters(
			session,
			[21, 22, 23, 24, 25].map((day) => ({
				kind: 'study-time',
				at: `2026-09-${day}T10:00:00Z`,
				detail: { durationMs: 60000 }
			}))
		);
		const lapsed = repo.studyOverview('Europe/Brussels', new Date('2026-10-15T12:00:00Z'));
		const kept = repo.studyOverview('Europe/Brussels', new Date('2026-10-01T12:00:00Z'));
		expect([lapsed.streak, kept.streak]).toEqual([0, 5]);
		// The streak comes from the same history as the week card: a withdrawal takes it back.
		repo.withdrawSession(session, 'test');
		expect(repo.studyOverview('Europe/Brussels', new Date('2026-10-01T12:00:00Z')).streak).toBe(0);
	} finally {
		db.close();
	}
});

it('keeps how a session was taken in beside its lookup answer, changing neither memory nor its end', async () => {
	const db = await freshDatabase();
	try {
		const repo = new Repository(db);
		const [id] = await buildHistory(repo, ['你好'], []);
		const session = repo.startSession(id, 'media');
		const at = '2026-10-04T10:00:00Z';
		const later = '2026-10-04T18:00:00Z';
		repo.recordEncounters(session, [
			{
				kind: 'played',
				at,
				documentId: id,
				fromOffset: 0,
				toOffset: 2,
				mediaMs: 0,
				textVisible: false,
				detail: { toMs: 40000 }
			},
			{ kind: 'session-end', at },
			{ kind: 'attention', at, detail: { answer: 'all' } }
		]);
		const memory = () => queryRows(db, 'SELECT * FROM memory ORDER BY lexeme_id, skill');
		const before = memory();
		repo.recordEncounters(session, [
			{ kind: 'engagement', at: later, detail: { mode: 'watched', attentive: null } },
			{
				kind: 'engagement',
				at: later,
				detail: { mode: 'listened', attentive: 'partly', followable: 'no' }
			}
		]);
		expect(memory()).toEqual(before);
		expect(repo.studySessions()[0]).toMatchObject({
			answer: 'all',
			lastAt: at,
			engagement: { mode: 'listened', attentive: 'partly', followable: 'no' }
		});
	} finally {
		db.close();
	}
});

it('records only visible non-idle reading time and closes once, with recoverable write errors', async () => {
	let clock = Date.parse('2026-09-30T10:00:00Z');
	const events: Parameters<Repository['recordEncounters']>[1] = [];
	let fail = false;
	const recorder = new Recorder(
		{
			startSession: async () => 1,
			recordEncounters: async (_id, batch) => {
				if (fail) throw new Error('offline');
				events.push(...batch);
			}
		},
		1,
		'reading',
		[],
		() => clock
	);
	try {
		recorder.read(0, 2);
		clock += 10000;
		recorder.setVisible(false);
		clock += 3600000;
		recorder.setVisible(true);
		recorder.read(0, 2);
		clock += 120000;
		await recorder.flush();
		await recorder.flush();
		expect(
			events
				.filter((e) => e.kind === 'study-time')
				.reduce((n, e) => n + Number(e.detail?.durationMs), 0)
		).toBe(70000);
		fail = true;
		await expect(recorder.finish()).rejects.toThrow();
		fail = false;
		expect(await recorder.finish()).toBe(1);
		await recorder.close();
		expect(events.filter((e) => e.kind === 'session-end')).toHaveLength(1);
	} finally {
		fail = false;
		await recorder.close();
	}
});

// Issue #32: opening a video and leaving it put a "0 sec recorded" session on Progress, asking for
// feedback. A session asks only after 10 s of activity or playback, ended or not.
it('asks for feedback only after 10 s of activity or playback', async () => {
	const db = await freshDatabase();
	try {
		const repo = new Repository(db);
		const [id] = await buildHistory(repo, ['你好'], []);
		const at = '2026-10-09T13:34:12Z';
		const played = (toMs: number) => ({
			kind: 'played',
			at,
			documentId: id,
			fromOffset: 0,
			toOffset: 2,
			mediaMs: 0,
			textVisible: false,
			detail: { toMs }
		});
		const reading = (durationMs: number) => ({ kind: 'study-time', at, detail: { durationMs } });
		const end = { kind: 'session-end', at };
		const sessions = {
			visit: [
				{ kind: 'setting', at, detail: { name: 'stage', value: true } },
				{ kind: 'seek', at, documentId: id, detail: { fromMs: 0, toMs: 613785 } },
				end
			],
			nineSeconds: [reading(9999), played(9999), end],
			tenSecondsRead: [reading(10000)],
			tenSecondsPlayed: [played(10000), end],
			answeredVisit: [end, { kind: 'attention', at, detail: { answer: 'all' } }]
		};
		const ids = new Map<number, string>();
		for (const [name, encounters] of Object.entries(sessions)) {
			const session = repo.startSession(id, name.includes('Played') ? 'media' : 'reading');
			repo.recordEncounters(session, encounters);
			ids.set(session, name);
		}
		const listed = repo
			.studySessions()
			.map((s) => ids.get(s.id))
			.sort();
		expect(listed).toEqual(['answeredVisit', 'tenSecondsPlayed', 'tenSecondsRead']);
	} finally {
		db.close();
	}
});

it('splits a week of video time by the watched or listened answer, latest answer winning (#63)', async () => {
	const db = await freshDatabase();
	try {
		const repo = new Repository(db);
		const [id] = await buildHistory(repo, ['你好'], []);
		const at = '2026-09-30T10:00:00Z';
		const sessions = [0, 1, 2, 3].map(() => repo.startSession(id, 'media'));
		const text = repo.startSession(id, 'reading');
		for (const [n, session] of [...sessions, text].entries())
			repo.recordEncounters(session, [
				{ kind: 'study-time', at, detail: { durationMs: (n + 1) * 1000 } }
			]);
		repo.recordEncounters(sessions[0], answerEncounters('none', 'listened', null, at));
		repo.recordEncounters(sessions[0], answerEncounters('none', 'watched', null, at));
		repo.recordEncounters(sessions[1], answerEncounters('none', 'listened', null, at));
		repo.recordEncounters(sessions[2], answerEncounters('all', undefined, null, at));
		expect(repo.studyOverview('Europe/Brussels', new Date(at)).week.video).toEqual({
			watched: 1000,
			listened: 2000,
			other: 3000 + 4000
		});
	} finally {
		db.close();
	}
});

it('sums the week and streak where they are stored, as the events one by one would (Progress speed)', async () => {
	const db = await freshDatabase();
	try {
		const repo = new Repository(db);
		const [id] = await buildHistory(repo, ['你好'], []);
		const now = new Date('2026-10-29T12:00:00Z');
		const watched = repo.startSession(id, 'media');
		const listened = repo.startSession(id, 'media');
		const unanswered = repo.startSession(id, 'media');
		const reading = repo.startSession(id, 'reading');
		const withdrawn = repo.startSession(id, 'reading');
		const ways = new Map<number, VideoWay | undefined>([
			[watched, 'watched'],
			[listened, 'listened'],
			[unanswered, 'other'],
			[reading, undefined]
		]);
		const events: StudyEvent[] = [];
		const word = repo.getDocument(id).tokens.find((token) => token.isWord)!.lexemeId!;
		const record = (
			session: number | null,
			kind: string,
			at: string,
			detail: Record<string, unknown>
		) => {
			if (session === null) repo.recordReview(word, 3, undefined, at);
			else repo.recordEncounters(session, [{ kind, at, detail }]);
			if (session !== withdrawn)
				events.push({
					kind,
					at,
					detail: { ...detail },
					video: session === null ? undefined : ways.get(session)
				});
		};
		// Five weeks back for the streak, across the DST change of 25 October, around a 4 AM day end.
		for (let day = 0; day < 36; day++) {
			const date = new Date(Date.UTC(2026, 8, 24 + day));
			const stamp = (h: number, m: number) =>
				new Date(date.getTime() + h * 3_600_000 + m * 60_000).toISOString();
			if (day % 7 === 6) continue;
			for (const [n, session] of [watched, listened, unanswered, reading, withdrawn].entries())
				record(session, 'study-time', stamp(2 + n, 50), { durationMs: 20000 + n * 9000 });
			record(reading, 'study-time', stamp(2, 52), { durationMs: 60000 });
			for (let r = 0; r < (day % 3) + 2; r++)
				record(null, 'review', stamp(3, 5 + r), { skill: 'reading', grade: 3 });
		}
		repo.recordEncounters(watched, answerEncounters('none', 'watched', null, now.toISOString()));
		repo.recordEncounters(listened, answerEncounters('none', 'listened', null, now.toISOString()));
		repo.withdrawSession(withdrawn, 'test');
		// Later than now, in now's quarter hour: counted by neither.
		repo.recordEncounters(reading, [
			{ kind: 'study-time', at: '2026-10-29T12:10:00Z', detail: { durationMs: 60000 } }
		]);

		for (const hour of [0, 4]) {
			const overview = repo.studyOverview('Europe/Brussels', now, hour);
			expect(overview.week).toEqual(studyWeek(events, 'Europe/Brussels', now, hour));
			expect(overview.streak).toBe(studyStreak(events, 'Europe/Brussels', now, hour));
			expect(overview.streak).toBeGreaterThan(5);
		}
	} finally {
		db.close();
	}
});
