<script lang="ts" module>
	export interface LineWord {
		key: number;
		text: string;
		isWord: boolean;
		/** A class for the word's marking, e.g. `state-known`. */
		mark?: string;
		/** Its characters with their pinyin, once known, shown above them. */
		chars?: { c: string; py: string }[];
	}
</script>

<script lang="ts">
	import { lineAt, playingAt, replayStart, stopAt, type Cue } from '$lib/media/subtitles';
	import { playbackUrl, type MediaFile } from '$lib/media/files';
	import { landscapeWhileFullscreen } from '$lib/media/orientation';
	import { Slowdown } from '$lib/media/slowdown';
	import { PAUSE_STEPS } from '$lib/media/linepauses';
	import type { English } from '$lib/translation/lines';
	import { tick, untrack, type Snippet } from 'svelte';
	import { lineWindow, offsetOf } from '$lib/media/line-window';
	import { resolve } from '$app/paths';
	import type { Recorder } from './recorder';
	import { ShadowTake } from './shadowing.svelte';
	import type { Lines } from './lazy-lines';

	/**
	 * A player with its subtitle lines underneath: the current line follows playback, ▸ seeks to a
	 * line, and tapping a word pauses. Shared by a stored media document and one still being
	 * transcribed, which differ only in where the lines come from.
	 */
	let {
		file,
		cues,
		sourceCues,
		lines,
		language = 'zh',
		startAt = 0,
		translations = [],
		askable = false,
		onask,
		online,
		status,
		onword,
		onedit,
		recorder,
		title,
		artist,
		soundFile,
		until,
		back,
		englishShown = false,
		player = $bindable(null)
	}: {
		file: MediaFile;
		cues: Cue[];
		/** Playing a part from a hardcore step (spec 014): stop here, in seconds, and offer `back`. */
		until?: number;
		/** Where the ← and the end of the part go back to; the library without it. */
		back?: string;
		/** English shown from the start, for this visit only (hardcore's English preview). */
		englishShown?: boolean;
		/**
		 * The document's own lines, when `cues` shows some of them as one (a clause the subtitles cut):
		 * what the recorder counts in, since the offsets it writes are theirs.
		 */
		sourceCues?: Cue[];
		lines: Lines<LineWord[]>;
		language?: string;
		startAt?: number;
		/** English for line i, from whichever translator has it best (ADR-0023); revealed per line. */
		translations?: (English | undefined)[];
		/** Whether English can still be asked for, so every line offers it. */
		askable?: boolean;
		/** The reader wants line i's English and it is not there yet. */
		onask?: (line: number) => void;
		/** Playback moved to line i. */
		online?: (line: number) => void;
		/** What the page is waiting on (progress bars), shown on the stage as well as above the list. */
		status?: Snippet;
		onword: (line: number, word: LineWord) => void;
		/** A long press on line i: the reader wants to cut, join, time or move its lines by hand. */
		onedit?: (line: number) => void;
		/** Where what happens during playback is written down (spec 007). */
		recorder?: Recorder;
		/** What the lock screen and headphones' controls say is playing. */
		title?: string;
		artist?: string;
		/** The video's sound alone (media/audio-track.ts): what plays while the screen is locked. */
		soundFile?: MediaFile;
		player?: HTMLMediaElement | null;
	} = $props();

	let url = $state<string | null>(null);
	let currentLine = $state(-1);
	const LONG_PRESS_MS = 550;
	let revealed = $state<number[]>([]);
	let showAll = $state(false);

	function reveal(line: number) {
		if (!translations[line]) onask?.(line);
		revealed = revealed.includes(line) ? revealed.filter((i) => i !== line) : [...revealed, line];
		if (revealed.includes(line)) recorder?.translation(sourceOf(line), translations[line]?.source);
	}
	/** How much English there is: every line with some, and those the LLM has improved. */
	const english = $derived({
		have: translations.filter(Boolean).length,
		improved: translations.filter((line) => line?.source === 'llm').length
	});
	const isAudio = $derived(/\.(m4a|mp3|ogg|opus|wav)$/i.test(file.name));

	$effect(() => {
		const made = playbackUrl(file);
		url = made.url;
		return made.release;
	});

	let soundUrl = $state<string | null>(null);
	$effect(() => {
		if (!soundFile) return;
		const made = playbackUrl(soundFile);
		soundUrl = made.url;
		return () => {
			made.release();
			soundUrl = null;
		};
	});

	function started() {
		if (!player) return;
		if (startAt > 0) player.currentTime = startAt;
		// Both: a new source resets playbackRate to defaultPlaybackRate.
		setRate(speed);
	}

	/** A video slows down through Signalsmith Stretch; an audio file, which plays on while the
	 *  screen is locked, keeps the browser's own way (Web Audio may be suspended in the background). */
	let slowdown = $state.raw<Slowdown | null>(null);
	$effect(() => {
		const made = player && !isAudio ? new Slowdown(player) : null;
		slowdown = made;
		return () => made?.dispose();
	});

	function setRate(rate: number) {
		if (slowdown) void slowdown.setRate(rate);
		else if (player) player.defaultPlaybackRate = player.playbackRate = rate;
	}

	/** The last line that started: a gap keeps the line before it, and nothing precedes line 0. */
	function follow() {
		const media = active();
		if (!media) return;
		const time = media.currentTime;
		if (until !== undefined && !media.paused && time >= until - 0.05) {
			media.pause();
			partEnded = true;
		}
		const at = playingAt(cues, time, replaying);
		if (at !== replaying) replaying = -1;
		if (!media.paused) recorder?.playing(sourceOf(at, time), moment());
		// The screen is locked: no animation frames, so watchLineEnd cannot stop at a line's end.
		if (away) checkLineEnd(media);
		if (at === currentLine) return;
		currentLine = at;
		take.discard();
		if (at >= 0) online?.(at);
		if (showList) void scrollToLine(at, true);
	}

	/**
	 * The list builds only the lines near the screen (issue #1: all 652 of a film took 1.3 s on the
	 * phone, behind the stage too). Each line built is measured; the rest are guessed at the average.
	 */
	const BUFFER_PX = 800;
	let list = $state<HTMLElement | null>(null);
	let heights: (number | undefined)[] = [];
	let measured = $state(0);
	let viewTop = $state(0);
	let viewHeight = $state(800);
	const estimate = $derived.by(() => {
		void measured;
		const known = heights.filter((h): h is number => h !== undefined);
		return known.length ? known.reduce((n, h) => n + h, 0) / known.length : 48;
	});
	const shown = $derived.by(() => {
		void measured;
		if (heights.length !== lines.length) heights = Array.from({ length: lines.length });
		return lineWindow(heights, estimate, viewTop, viewHeight, BUFFER_PX);
	});
	const built = $derived(
		Array.from({ length: shown.last - shown.first }, (_, k) => shown.first + k)
	);

	// Every line has the same margin, so it is read once. The height comes from the observer, which
	// has it from the layout just done: `getComputedStyle` and `offsetHeight` on each built line
	// forced one more layout per line (issue #41). It left the profile, but scrolling did not
	// measurably improve: the lines shown have to be built and laid out anyway.
	let margin: number | undefined;
	function measure(node: HTMLElement, line: number) {
		margin ??= parseFloat(getComputedStyle(node).marginBottom) || 0;
		let size: number | undefined;
		const note = () => {
			if (size === undefined) return;
			const height = size + margin!;
			if (heights[line] === height) return;
			heights[line] = height;
			measured++;
		};
		const observer = new ResizeObserver(([entry]) => {
			size = entry.borderBoxSize?.[0]?.blockSize ?? node.offsetHeight;
			note();
		});
		observer.observe(node);
		return {
			update(next: number) {
				line = next;
				note();
			},
			destroy: () => observer.disconnect()
		};
	}

	$effect(() => {
		if (!showList) return;
		let frame = 0;
		const look = () => {
			frame = 0;
			if (!list) return;
			viewTop = -list.getBoundingClientRect().top;
			viewHeight = window.innerHeight;
		};
		const soon = () => (frame ||= requestAnimationFrame(look));
		look();
		window.addEventListener('scroll', soon, { passive: true });
		window.addEventListener('resize', soon);
		return () => {
			cancelAnimationFrame(frame);
			window.removeEventListener('scroll', soon);
			window.removeEventListener('resize', soon);
		};
	});

	/** Bring line `at` to the middle of the screen, built first if it is far from what is built. */
	async function scrollToLine(at: number, smooth: boolean) {
		if (at < 0 || !list) return;
		const near = document.getElementById(`line-${at}`);
		if (near) return near.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' });
		const top = list.getBoundingClientRect().top + window.scrollY;
		window.scrollTo({ top: top + offsetOf(heights, estimate, at) - window.innerHeight / 2 });
		viewTop = -list.getBoundingClientRect().top;
		await tick();
		document.getElementById(`line-${at}`)?.scrollIntoView({ block: 'center' });
	}

	/**
	 * A long press on a line opens it for editing (onedit); the tap it ends in does nothing else, so
	 * a word is not looked up and the English not revealed. Moving the finger, as in scrolling, is no
	 * long press.
	 */
	function longPress(node: HTMLElement, line: number) {
		let timer: ReturnType<typeof setTimeout> | undefined;
		let x = 0;
		let y = 0;
		let fired = false;
		const cancel = () => clearTimeout(timer);
		const down = (event: PointerEvent) => {
			if (!onedit) return;
			fired = false;
			[x, y] = [event.clientX, event.clientY];
			cancel();
			timer = setTimeout(() => {
				fired = true;
				onedit?.(line);
			}, LONG_PRESS_MS);
		};
		const move = (event: PointerEvent) => {
			if (Math.hypot(event.clientX - x, event.clientY - y) > 10) cancel();
		};
		const click = (event: Event) => {
			if (!fired) return;
			fired = false;
			event.stopPropagation();
			event.preventDefault();
		};
		const menu = (event: Event) => {
			if (onedit) event.preventDefault();
		};
		const on: [string, EventListener, boolean?][] = [
			['pointerdown', down as EventListener],
			['pointermove', move as EventListener],
			['pointerup', cancel],
			['pointercancel', cancel],
			['click', click, true],
			['contextmenu', menu]
		];
		for (const [name, handler, capture] of on) node.addEventListener(name, handler, capture);
		return {
			update(next: number) {
				line = next;
			},
			destroy() {
				cancel();
				for (const [name, handler, capture] of on) node.removeEventListener(name, handler, capture);
			}
		};
	}

	/** The document's own line playing at `time`, for the recorder. */
	function sourceLineAt(time: number): number {
		return lineAt(sourceCues ?? cues, time);
	}

	/**
	 * The document's own line of shown line `line`, for the recorder: its first, or the one playing
	 * at `time` within it. Taken from the shown line, so a replay's lead-in counts as the line
	 * replayed, not the one before it.
	 */
	function sourceOf(line: number, time?: number): number {
		if (line < 0 || !cues[line]) return line;
		return sourceLineAt(time === undefined ? cues[line].start : Math.max(time, cues[line].start));
	}

	/**
	 * Every line's text is on screen while the page is (the stage and the list alike); with the
	 * screen locked it is heard only, which is what makes it listening (research R5).
	 */
	function moment() {
		const media = active();
		return {
			mediaMs: Math.round((media?.currentTime ?? 0) * 1000),
			// The chosen speed: the element's own may be held or nudged by the slow-down.
			speed: media?.defaultPlaybackRate ?? speed,
			textVisible: !away && document.visibilityState === 'visible'
		};
	}

	// --- Listening with the screen locked (asked for 2026-09-27: audio on the bike) ---

	/**
	 * Chrome pauses a hidden video within seconds (measured on the phone: ~14 s after locking), and
	 * will neither start nor keep playing anything with a video track while hidden, but an
	 * audio-only file plays on. So while the page is hidden the video's sound alone (`soundFile`)
	 * plays in `sound`, from where the video was, and hands back on return. Until that file has
	 * been made, a video simply pauses when the screen locks. An audio file needs none of this.
	 */
	let sound = $state<HTMLAudioElement | null>(null);
	let away = $state(false);

	/** Whichever element is playing now: the video, or its sound while the screen is locked. */
	function active(): HTMLMediaElement | null {
		return away ? sound : player;
	}

	function handOff() {
		if (isAudio || away || !player || !sound || player.paused) return;
		sound.currentTime = player.currentTime;
		sound.defaultPlaybackRate = sound.playbackRate = player.defaultPlaybackRate;
		away = true;
		player.pause();
		void sound.play();
	}

	function handBack() {
		if (!away || !player || !sound) return;
		const playing = !sound.paused;
		player.currentTime = sound.currentTime;
		sound.pause();
		away = false;
		if (playing) void player.play();
	}

	$effect(() => {
		const change = () => (document.visibilityState === 'hidden' ? handOff() : handBack());
		document.addEventListener('visibilitychange', change);
		return () => document.removeEventListener('visibilitychange', change);
	});

	$effect(() => landscapeWhileFullscreen(document, screen.orientation));

	/** A line's end, checked on timeupdate while locked: coarser than per frame, but it still stops. */
	function checkLineEnd(media: HTMLMediaElement) {
		stopAtLineEnd(media);
	}

	/**
	 * Stops at the end of the line playing now, and says whether it did. The line is taken from the
	 * time, not from currentLine: that follows a frame behind, so after "next line" it still named
	 * the line before, whose end is where the next begins, and playback stopped at once.
	 */
	function stopAtLineEnd(media: HTMLMediaElement): boolean {
		if ((!pauseEachLine && take.state !== 'recording') || media.paused) return false;
		const time = media.currentTime;
		const line = playingAt(cues, time, replaying);
		if (line < 0) return false;
		const end = stopAt(cues, line);
		if (stoppedAt === line && time < end - 0.5) stoppedAt = -1;
		if (time >= end - 0.05 && stoppedAt !== line) {
			stoppedAt = line;
			// A take ends here: play then hears the same line again, not the next (2026-11-16).
			const tookOver = take.state === 'recording';
			takeTail = tookOver;
			media.pause();
			if (tookOver) {
				media.currentTime = replayStart(cues, line);
				replaying = line;
			}
			return true;
		}
		return false;
	}

	/**
	 * Headphones' and the lock screen's buttons (Media Session). Headphones send three signals:
	 * one press play/pause, two "next track", three "previous track". Chosen by the reader: next
	 * replays the current sentence, previous goes to the one before.
	 */
	$effect(() => {
		if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
		const session = navigator.mediaSession;
		session.metadata = new MediaMetadata({ title: title ?? '', artist: artist ?? '' });
		const handlers: [MediaSessionAction, MediaSessionActionHandler][] = [
			['play', () => void active()?.play()],
			['pause', () => active()?.pause()],
			['nexttrack', () => replayFrom('media-key', false)],
			['previoustrack', () => replayFrom('media-key', true)]
		];
		for (const [action, handler] of handlers) {
			try {
				session.setActionHandler(action, handler);
			} catch {
				// An action this browser does not know: that button just does nothing here.
			}
		}
		return () => {
			for (const [action] of handlers) {
				try {
					session.setActionHandler(action, null);
				} catch {
					// As above.
				}
			}
		};
	});

	/** Replay the current sentence, or the one before it. */
	function replayFrom(via: string, before: boolean) {
		const line = before && currentLine > 0 ? currentLine - 1 : currentLine;
		recorder?.replay(sourceOf(currentLine), before && currentLine > 0, moment().mediaMs, via);
		seek(line);
	}

	/**
	 * Where playback was before a seek. By `seeking`, currentTime is already the target, and by
	 * `seeked` a timeupdate has passed, so the last timeupdate's time is kept and taken at `seeking`.
	 */
	let playedTo = 0;
	let seekFrom = 0;
	function noteTime() {
		const media = active();
		if (media && !media.seeking) playedTo = media.currentTime;
	}

	/**
	 * The line a replay started in its lead-in (subtitles.ts: LEAD_IN_S), until playback reaches
	 * it; -1 otherwise. Without it the line before would show, stop playback, end a take and be
	 * recorded as heard for those few tenths of a second.
	 */
	let replaying = -1;

	function seek(line: number) {
		const media = active();
		if (!media || !cues[line]) return;
		stoppedAt = -1;
		media.currentTime = replayStart(cues, line);
		replaying = line;
		void media.play();
	}

	/** Play shown line `line` from just before it, as a replay does: the line editor's ▶. */
	export function playLine(line: number) {
		seek(line);
	}

	/**
	 * Language Reactor's layout: the video fills the screen, with the current line on it, its
	 * English hidden until asked for (blurred until 2026-11-15, which still took the space). The
	 * list is one tap away. Remembered on this device only.
	 */
	let stage = $state(readPreference('reader.stage', true));
	const showList = $derived(!stage || isAudio);
	// svelte-ignore state_referenced_locally
	let blurEnglish = $state(englishShown ? false : readPreference('reader.blurEnglish', true));
	/** The hardcore part has played to its end (spec 014). */
	let partEnded = $state(false);
	function playPartAgain() {
		const media = active();
		if (!media) return;
		partEnded = false;
		media.currentTime = startAt;
		void media.play();
	}
	/** Stop at the end of every line, to repeat it or read it before going on. */
	let pauseEachLine = $state(readPreference('reader.pauseEachLine', false));
	// No speed-up: the reader is learning to follow natural speed, not to skim (2026-12-07).
	// Steps of 0.1, cycling upward: understand it slow, then work up to real speed (2026-12-10).
	const SPEEDS = [0.5, 0.6, 0.7, 0.8, 0.9, 1];
	let speed = $state(readSpeed());
	/** The line whose English the reader unblurred; the next line starts blurred again. */
	let unblurred = $state(-1);

	function readPreference(key: string, fallback: boolean): boolean {
		try {
			const kept = localStorage.getItem(key);
			return kept === null ? fallback : kept === 'true';
		} catch {
			return fallback;
		}
	}

	function keep(key: string, value: boolean) {
		try {
			localStorage.setItem(key, String(value));
		} catch {
			// Private mode or blocked storage: the choice just lasts for this visit.
		}
	}

	function readSpeed(): number {
		try {
			const kept = Number(localStorage.getItem('reader.speed'));
			// A kept 0.75 from the older steps goes to the nearest step; a faster one opens at 1×.
			return kept > 0 && kept < 1
				? SPEEDS.reduce((a, b) => (Math.abs(b - kept) < Math.abs(a - kept) ? b : a))
				: 1;
		} catch {
			return 1;
		}
	}

	function nextSpeed() {
		speed = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length];
		setRate(speed);
		if (sound) sound.playbackRate = speed;
		recorder?.setting('speed', speed);
		try {
			localStorage.setItem('reader.speed', String(speed));
		} catch {
			// As keep() below: the choice lasts for this visit.
		}
	}

	/** Longer pauses at line ends (#68): a stage button, shown from the ⋯ menu, cycles the extra
	 *  time. Hidden means off, so nothing changes playback without a button on screen. */
	let pauseButton = $state(readPreference('reader.pauseButton', false));
	let pauseLength = $state(readPreference('reader.pauseButton', false) ? readPauseLength() : 0);
	$effect(() => {
		if (slowdown) void slowdown.setPauses(cues, pauseLength);
	});

	function readPauseLength(): number {
		try {
			const kept = Number(localStorage.getItem('reader.pauseLength'));
			return PAUSE_STEPS.includes(kept) ? kept : 0;
		} catch {
			return 0;
		}
	}

	function setPauseLength(value: number) {
		pauseLength = value;
		recorder?.setting('linePause', value);
		try {
			localStorage.setItem('reader.pauseLength', String(value));
		} catch {
			// As keep() below: the choice lasts for this visit.
		}
	}

	function nextPauseLength() {
		setPauseLength(PAUSE_STEPS[(PAUSE_STEPS.indexOf(pauseLength) + 1) % PAUSE_STEPS.length]);
	}

	function togglePauseButton() {
		pauseButton = !pauseButton;
		keep('reader.pauseButton', pauseButton);
		if (!pauseButton && pauseLength) setPauseLength(0);
	}

	function togglePauseEachLine() {
		pauseEachLine = !pauseEachLine;
		keep('reader.pauseEachLine', pauseEachLine);
		recorder?.setting('stopAfterLine', pauseEachLine);
		stoppedAt = -1;
	}

	/** Controls hidden for plain watching: only the video and its lines. For this visit only. */
	let bare = $state(false);
	/** The stage's less used buttons, behind ⋯. */
	let menuOpen = $state(false);
	function playOrPause() {
		const media = active();
		if (!media) return;
		if (media.paused) void media.play();
		else media.pause();
	}

	/** The line already stopped at, so pressing play again carries on into the next one. */
	let stoppedAt = -1;

	/**
	 * Every frame while playing, not on timeupdate: that fires about every quarter second, which
	 * let the next line's first word through. A line ends at its own end or where the next begins,
	 * whichever is first, since cues can overlap. Checked before follow() moves on to the next line.
	 */
	function watchLineEnd() {
		if (!player || player.paused) return;
		if (stopAtLineEnd(player)) return;
		follow();
		requestAnimationFrame(watchLineEnd);
	}

	/**
	 * What English the session opens with, since both are remembered across sessions: in the stage
	 * with blur off, every line's English is on screen (2026-10-04).
	 */
	$effect(() => {
		const opened = recorder;
		if (!opened) return;
		untrack(() => {
			opened.noteAtStart('stage', stage);
			opened.noteAtStart('blurEnglish', blurEnglish);
		});
	});

	function setStage(on: boolean) {
		stage = on;
		if (!on) take.discard();
		keep('reader.stage', on);
		recorder?.setting('stage', on);
		if (!on && document.fullscreenElement) void document.exitFullscreen();
		if (!on) void tick().then(() => scrollToLine(currentLine, false));
	}

	function toggleBlur() {
		blurEnglish = !blurEnglish;
		keep('reader.blurEnglish', blurEnglish);
		recorder?.setting('blurEnglish', blurEnglish);
	}

	/** The whole app, not the video element: the word sheet has to show on top of it. */
	async function toggleFullscreen() {
		try {
			if (document.fullscreenElement) await document.exitFullscreen();
			else {
				await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
				await (screen.orientation as { lock?: (o: string) => Promise<void> }).lock?.('landscape');
			}
		} catch {
			// Refused or unsupported (a phone kept upright, an iPhone): the stage still fills the app.
		}
	}

	function showEnglish() {
		if (currentLine < 0) return;
		if (!translations[currentLine]) onask?.(currentLine);
		unblurred = unblurred === currentLine ? -1 : currentLine;
		if (unblurred === currentLine)
			recorder?.translation(sourceOf(currentLine), translations[currentLine]?.source);
	}

	/**
	 * ◀ goes to the line before; ↻ starts this one again. Asked for 2026-10-04, replacing ◀'s
	 * Language Reactor behaviour and ↻'s double press, which went to the line before.
	 */
	function previous() {
		if (currentLine < 0) return;
		replayFrom('previous-button', true);
	}

	function replay() {
		if (currentLine < 0) return;
		recorder?.replay(sourceOf(currentLine), false, moment().mediaMs);
		seek(currentLine);
	}

	/**
	 * Shadowing: record yourself over a line, then hear it back. The take ends 2 s after the line
	 * ends (playback stops there while recording, ❚❚ or not; #61), or at any other pause, and is
	 * thrown away when the line changes. Clarified with the reader 2026-11-16: ● also replays the line, and ■ keeps
	 * what was recorded.
	 */
	let shadowing = $state(readPreference('reader.shadowing', false));
	/** The line's end paused playback during a take: the take runs on for TAIL_MS (#61). */
	let takeTail = false;
	const TAIL_MS = 2000;
	const take = new ShadowTake();
	$effect(() => () => take.discard());

	function toggleShadowing() {
		shadowing = !shadowing;
		keep('reader.shadowing', shadowing);
		recorder?.setting('shadowing', shadowing);
		if (!shadowing) take.discard();
	}

	async function record() {
		if (currentLine < 0) return;
		if (await take.start()) replayFrom('shadow-record', false);
	}

	/** Pauses too: playing on into the next line would throw the take away. */
	function stopTake() {
		take.stop();
		active()?.pause();
	}

	function playTake() {
		active()?.pause();
		take.play();
	}

	function paused() {
		recorder?.paused();
		if (takeTail) take.stopAfter(TAIL_MS);
		else take.stop();
		takeTail = false;
	}

	/** Playing again during a take's tail ends the take, so the replay is not recorded into it. */
	function playing() {
		if (take.tailing) take.stop();
		watchLineEnd();
	}

	function tap(line: number, word: LineWord) {
		active()?.pause();
		onword(line, word);
	}
</script>

<!-- No whitespace inside: this is Chinese, and any gap in the markup would show between characters. -->
{#snippet rubied(word: LineWord)}{#if word.chars}{#each word.chars as ch, i (i)}{#if ch.py}<ruby
					>{ch.c}<rt>{ch.py}</rt></ruby
				>{:else}{ch.c}{/if}{/each}{:else}{word.text}{/if}{/snippet}

{#if partEnded}
	<div class="part-ended" role="status">
		<p>End of the part.</p>
		<button onclick={playPartAgain}>Again</button>
		<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- back is resolved by its maker -->
		{#if back}<a class="part-back" href={back}>Back to the session</a>{/if}
	</div>
{/if}

{#if url}
	{#if isAudio}
		<audio
			class="player"
			controls
			src={url}
			bind:this={player}
			ontimeupdate={() => (noteTime(), follow())}
			onloadedmetadata={started}
			onpause={() => recorder?.paused()}
			onseeking={() => (seekFrom = playedTo)}
			onseeked={() => recorder?.seek(Math.round(seekFrom * 1000), moment().mediaMs)}
		></audio>
	{:else}
		<div class="media" class:stage>
			{#if stage && status}<div class="stage-status">{@render status()}</div>{/if}
			<!-- svelte-ignore a11y_media_has_caption -->
			<!-- No full screen of the player's own: it showed the bare video, without the subtitles on
			     it. ⛶ on the stage is the one full screen, the whole app's. -->
			<video
				class="player"
				controls={!bare}
				onclick={bare ? playOrPause : undefined}
				controlslist="nofullscreen"
				disablepictureinpicture
				playsinline
				src={url}
				bind:this={player}
				ontimeupdate={() => (noteTime(), follow())}
				onplay={playing}
				onloadedmetadata={started}
				onpause={paused}
				onseeking={() => (seekFrom = playedTo)}
				onseeked={() => recorder?.seek(Math.round(seekFrom * 1000), moment().mediaMs)}
			></video>
			<!-- The video's own sound, for while the screen is locked (handOff). Never shown. -->
			{#if soundUrl}<audio
					src={soundUrl}
					preload="auto"
					bind:this={sound}
					ontimeupdate={() => away && (noteTime(), follow())}
					onpause={() => away && paused()}
					onseeking={() => away && (seekFrom = playedTo)}
					onseeked={() => away && recorder?.seek(Math.round(seekFrom * 1000), moment().mediaMs)}
				></audio>{/if}
			{#if stage}
				{#if bare}
					<button class="unbare" onclick={() => (bare = false)} aria-label="Show the buttons"
						>⋯</button
					>
				{/if}
				<!-- Only what is used all the time sits on the video; the rest waits behind ⋯. The
				     buttons for a line flank it, in the bars beside a widescreen video, so the line
				     itself sits low (2026-11-15). Rearranging them is in the backlog. -->
				<div class="bar" class:hidden={bare}>
					<!-- The stage covers the page, its back link too: without this, a video had no way out
					     but Android's back gesture. -->
					<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- back is resolved by its maker -->
					<a class="back-to-videos" href={back ?? resolve('/')} aria-label="Back">←</a>
					<span class="grow"></span>
					<button onclick={toggleFullscreen} aria-label="Full screen">⛶</button>
					<button
						onclick={() => (menuOpen = !menuOpen)}
						aria-expanded={menuOpen}
						aria-label="More buttons">⋯</button
					>
				</div>
				<div class="menu" class:hidden={bare || !menuOpen}>
					<button onclick={() => setStage(false)} aria-label="All lines">☰ All lines</button>
					<button onclick={toggleBlur} aria-pressed={!blurEnglish} class:on={!blurEnglish}
						>Always show English</button
					>
					<button onclick={toggleShadowing} aria-pressed={shadowing} class:on={shadowing}
						>● Recording for shadowing</button
					>
					{#if !isAudio}
						<button onclick={togglePauseButton} aria-pressed={pauseButton} class:on={pauseButton}
							>+s Longer pauses</button
						>
					{/if}
					<button onclick={() => ((bare = true), (menuOpen = false))} aria-label="Hide the buttons"
						>✕ Hide buttons</button
					>
				</div>
				<div class="under" class:bare>
					<div class="side" class:hidden={bare}>
						<button onclick={previous} aria-label="Previous line">◀</button>
						<button onclick={replay} aria-label="Replay this line">↻</button>
						<button onclick={() => seek(currentLine + 1)} aria-label="Next line">▶</button>
						<button
							class="setting"
							onclick={togglePauseEachLine}
							aria-pressed={pauseEachLine}
							class:on={pauseEachLine}
							aria-label="Stop after each line">❚❚</button
						>
					</div>
					{#if currentLine >= 0 && lines.at(currentLine)}
						<div class="subtitles" use:longPress={currentLine}>
							<p class="chinese" lang={language}>
								{#each lines.at(currentLine) ?? [] as word (word.key)}{#if word.isWord}<button
											class="token {word.mark ?? 'state-none'}"
											onclick={() => tap(currentLine, word)}>{@render rubied(word)}</button
										>{:else}<span class="token">{word.text}</span>{/if}{/each}
							</p>
							{#if !blurEnglish || unblurred === currentLine}
								<button
									class="english-line"
									class:quick={translations[currentLine]?.source === 'quick'}
									title={translations[currentLine]?.source === 'human'
										? "From the video's English subtitles"
										: undefined}
									lang="en"
									onclick={showEnglish}
									>{translations[currentLine]?.text ??
										(askable ? 'translating…' : 'No English yet')}</button
								>
							{/if}
						</div>
					{:else}
						<span></span>
					{/if}
					<div class="side" class:hidden={bare}>
						{#if shadowing}
							{#if take.error}
								<button class="shadow-error" aria-live="assertive" onclick={() => (take.error = '')}
									>{take.error}</button
								>
							{/if}
							{#if take.state === 'recorded'}
								<button onclick={playTake} class:on={take.playing} aria-label="Play your recording"
									>▶ me</button
								>
							{/if}
							{#if take.state === 'recording'}
								<button class="recording" onclick={stopTake} aria-label="Stop recording">■</button>
							{:else}
								<button
									class="record"
									onclick={record}
									disabled={take.state === 'starting' || currentLine < 0}
									aria-label="Record yourself over this line">●</button
								>
							{/if}
						{/if}
						{#if blurEnglish}
							<button
								onclick={showEnglish}
								aria-pressed={currentLine >= 0 && unblurred === currentLine}
								class:on={currentLine >= 0 && unblurred === currentLine}
								aria-label="Show this line's English">EN</button
							>
						{/if}
						{#if pauseButton && !isAudio}
							<button
								class="setting"
								class:on={pauseLength > 0}
								onclick={nextPauseLength}
								aria-label="Longer pauses at line ends">+{pauseLength}s</button
							>
						{/if}
						<button class="setting" onclick={nextSpeed} aria-label="Playback speed">{speed}×</button
						>
					</div>
				</div>
			{/if}
		</div>
		{#if !stage}
			<button class="to-stage" onclick={() => setStage(true)}>▶ Full screen with subtitles</button>
			{#if status}{@render status()}{/if}
		{/if}
	{/if}
{/if}

{#if askable || translations.some(Boolean)}
	<label class="all-english" class:hidden={stage && !isAudio}>
		<input
			type="checkbox"
			bind:checked={showAll}
			onchange={() => recorder?.setting('showAllEnglish', showAll)}
		/>
		Show all English
		<small>
			· {english.have} of {lines.length} lines{english.improved > 0
				? `, ${english.improved} improved`
				: ''}
		</small>
	</label>
{/if}

<!-- No whitespace between words: this is Chinese, and the browser renders any gap the markup has. -->
{#if showList}
	<div class="reading lines" lang={language} bind:this={list}>
		<div style:height="{shown.before}px"></div>
		{#each built as i (i)}
			{@const line = lines.at(i)}
			<p id="line-{i}" class:current={i === currentLine} use:measure={i} use:longPress={i}>
				{#if cues[i]}<button class="seek" aria-label="Play from here" onclick={() => seek(i)}
						>▸</button
					>{/if}{#each line as word (word.key)}{#if word.isWord}<button
							class="token {word.mark ?? 'state-none'}"
							onclick={() => tap(i, word)}>{@render rubied(word)}</button
						>{:else}<span class="token">{word.text}</span
						>{/if}{/each}{#if translations[i] || (askable && cues[i])}<button
						class="reveal"
						aria-label="Show the English"
						aria-pressed={(showAll && !translations[i]?.continues) || revealed.includes(i)}
						onclick={() => reveal(i)}>EN</button
					>{/if}{#if (showAll && !translations[i]?.continues) || revealed.includes(i)}{#if translations[i]}<span
							class="english"
							class:quick={translations[i]?.source === 'quick'}
							title={translations[i]?.source === 'quick'
								? 'Quick translation'
								: translations[i]?.source === 'human'
									? "From the video's English subtitles"
									: undefined}
							lang="en">{translations[i]?.text}</span
						>{:else if askable && cues[i]}<span class="english pending">translating…</span
						>{/if}{/if}
			</p>
		{/each}
		<div style:height="{shown.after}px"></div>
	</div>
{/if}

<style>
	.part-ended {
		position: fixed;
		left: 1rem;
		right: 1rem;
		bottom: calc(1rem + env(safe-area-inset-bottom));
		max-width: 30rem;
		margin: 0 auto;
		z-index: 60;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.6rem;
		padding: 0.8rem 1rem;
		border-radius: 14px;
		background: var(--surface);
		border: 1px solid var(--rule);
		box-shadow: 0 6px 24px rgb(0 0 0 / 0.25);
	}
	.part-ended p {
		margin: 0;
		flex: 1 1 100%;
		font-weight: 600;
	}
	.part-ended button,
	.part-back {
		min-height: 44px;
		display: inline-flex;
		align-items: center;
		padding: 0 1rem;
		border-radius: 10px;
	}
	.part-back {
		background: var(--accent);
		color: var(--on-accent);
		text-decoration: none;
		font-weight: 600;
	}
	.hidden {
		display: none;
	}
	.media.stage {
		position: fixed;
		inset: 0;
		z-index: 5;
		background: #000;
		display: flex;
		flex-direction: column;
		justify-content: center;
	}
	.media.stage .player {
		position: static;
		width: 100%;
		height: 100%;
		max-height: none;
		object-fit: contain;
	}
	/* Above the video, which as a flex item with a z-index of its own would cover it. */
	.bar {
		position: absolute;
		z-index: 2;
		top: 0;
		left: 0;
		right: 0;
		display: flex;
		gap: 0.5rem;
		padding: 0.5rem;
		justify-content: space-between;
	}
	.grow {
		flex: 1;
	}
	.bar button,
	.bar .back-to-videos,
	.menu button,
	.side button {
		background: rgb(0 0 0 / 55%);
		color: #fff;
		border: 1px solid rgb(255 255 255 / 30%);
		border-radius: 999px;
		padding: 0.3rem 0.8rem;
		min-height: 0;
	}
	.bar button,
	.bar .back-to-videos {
		white-space: nowrap;
	}
	.bar .back-to-videos {
		display: inline-flex;
		align-items: center;
		text-decoration: none;
		font-size: 1.1rem;
	}
	.stage-status {
		position: absolute;
		top: 3rem;
		left: 0.75rem;
		right: 0.75rem;
		color: #fff;
		background: rgb(0 0 0 / 55%);
		border-radius: 8px;
		padding: 0.2rem 0.6rem;
	}
	/* The status snippet often renders nothing; the empty box's padding was a dark strip across
	   the top of the video. */
	.stage-status:empty {
		display: none;
	}
	.stage-status :global(.progress-bar) {
		color: #fff;
	}
	.menu {
		position: absolute;
		top: 3rem;
		right: 0.5rem;
		z-index: 2;
		display: flex;
		flex-direction: column;
		align-items: stretch;
		gap: 0.4rem;
		padding: 0.5rem;
		border-radius: 12px;
		background: rgb(0 0 0 / 75%);
	}
	.menu button {
		text-align: left;
	}
	.menu button.on,
	.side button.on {
		background: var(--accent);
		opacity: 1;
	}
	/* The line and the buttons beside it, just above the video's own controls along the bottom
	   edge; at the edge itself when those are hidden. */
	.under {
		position: absolute;
		left: 0;
		right: 0;
		bottom: 4.5rem;
		display: grid;
		grid-template-columns: auto 1fr auto;
		align-items: end;
		gap: 0.5rem;
		padding: 0 0.5rem;
		pointer-events: none;
	}
	.under.bare {
		bottom: 0.5rem;
	}
	.side {
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
	}
	.side button {
		min-width: 2.75rem;
		min-height: 2.5rem;
		padding: 0.2rem 0.5rem;
	}
	.side .record {
		color: #e53935;
	}
	.side .recording {
		background: #e53935;
		animation: recording 1s ease-in-out infinite alternate;
	}
	@keyframes recording {
		to {
			opacity: 0.6;
		}
	}
	.side .shadow-error {
		max-width: 8rem;
		font-size: 0.8rem;
		border-color: #e53935;
	}
	.side .setting {
		font-size: 0.85rem;
		opacity: 0.6;
		border-color: transparent;
	}
	.subtitles {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 0.3rem;
		text-align: center;
	}
	.under > *,
	.subtitles > * {
		pointer-events: auto;
	}
	.under > .subtitles {
		pointer-events: none;
	}
	.chinese {
		margin: 0;
		font-size: 1.5rem;
		line-height: 1.5;
		color: #fff;
		background: rgb(0 0 0 / 60%);
		border-radius: 8px;
		padding: 0.1rem 0.5rem;
	}
	/* Subtitle words sit together as a sentence, not spaced like the list's tap targets. */
	.chinese .token {
		color: #fff;
		padding: 0;
		margin: 0;
		min-width: 0;
		min-height: 0;
	}
	/* Pinyin on the video: light on the dark band, like the line itself. */
	.chinese rt {
		color: rgb(255 255 255 / 75%);
	}
	/* On video, an unjudged word is coloured like a subtitle highlight rather than tinted: a tint
	   under white text on black turned muddy. */
	.chinese .token.state-none {
		color: #ffd75e;
		background: none;
	}
	.english-line {
		font-size: 1rem;
		color: #fff;
		background: rgb(0 0 0 / 60%);
		border: none;
		border-radius: 8px;
		padding: 0.2rem 0.6rem;
		min-height: 0;
	}
	/*
	 * Held upright, a video is a strip across the middle, and subtitles on it would sit far from
	 * nothing. So portrait stacks: the video at the very top under ← and ⛶ (no black band for them,
	 * 2026-11-24), the status, then the current line.
	 */
	@media (orientation: portrait) {
		.media.stage {
			justify-content: flex-start;
			overflow-y: auto;
		}
		.media.stage .player {
			order: -1;
			height: auto;
			max-height: 45vh;
			flex: none;
		}
		.stage-status {
			position: static;
			margin: 0.5rem 0.75rem 0;
		}
		/* Room enough below the video: the line takes the whole width, its buttons under it. */
		.under {
			position: static;
			margin-top: 1rem;
			grid-template-columns: auto 1fr auto;
			grid-template-areas: 'line line line' 'left . right';
			row-gap: 1rem;
		}
		.under > :first-child {
			grid-area: left;
		}
		.under > :nth-child(2) {
			grid-area: line;
		}
		.under > :last-child {
			grid-area: right;
		}
	}
	.english-line.quick {
		font-style: italic;
	}
	.hidden {
		display: none !important;
	}
	.unbare {
		position: absolute;
		top: 0.5rem;
		right: 0.5rem;
		z-index: 1;
		background: rgb(0 0 0 / 35%);
		color: rgb(255 255 255 / 70%);
		border: none;
		border-radius: 999px;
		padding: 0.2rem 0.7rem;
		min-height: 0;
	}
	.to-stage {
		display: block;
		margin: 0.4rem 0;
		font-size: 0.85rem;
	}
	.player {
		position: sticky;
		top: 0;
		z-index: 1;
		width: 100%;
		max-height: 35vh;
		background: #000;
	}
	audio.player {
		background: var(--bg, #fff);
	}
	.lines {
		line-height: 1.7;
	}
	.lines p {
		margin: 0 0 0.4rem;
		padding: 0.1rem 0.25rem;
		border-radius: 6px;
	}
	/* A long press opens the line for editing, not the system's text selection. */
	.lines p,
	.subtitles {
		-webkit-user-select: none;
		user-select: none;
		-webkit-touch-callout: none;
	}
	.lines p.current {
		background: color-mix(in srgb, currentColor 8%, transparent);
	}
	.reveal {
		font-size: 0.65rem;
		vertical-align: middle;
		margin-left: 0.4rem;
		padding: 0 0.3rem;
		min-height: 0;
		min-width: 0;
		opacity: 0.5;
	}
	.english {
		display: block;
		font-size: 0.95rem;
		line-height: 1.4;
		color: var(--muted);
		margin: 0.1rem 0 0.2rem;
	}
	.english.quick {
		font-style: italic;
	}
	.english.pending {
		opacity: 0.6;
	}
	.all-english {
		display: block;
		font-size: 0.85rem;
		margin: 0.4rem 0;
	}
	.seek {
		font-size: 0.8rem;
		vertical-align: middle;
		margin-right: 0.3rem;
		padding: 0 0.3rem;
		min-height: 0;
		min-width: 0;
		opacity: 0.6;
	}
</style>
