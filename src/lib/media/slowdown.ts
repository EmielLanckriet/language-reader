/**
 * Slower playback that keeps the voice's pitch, through Signalsmith Stretch instead of the
 * browser's own pitch keeping (Chromium's WSOLA). In a blind test on 都挺好 the browser's version
 * rated lowest at every speed below 1×, worst with music under the speech
 * (scripts/measure/stretch, 2026-12-10).
 *
 * Below 1× the video plays muted and a hidden copy of its sound (`lead`) plays the same file,
 * slowed by resampling (slower and lower, like a tape) and shifted back up by the stretcher. The
 * lead's sound reaches the speakers ~0.5 s after it is asked to play on the phone (starting,
 * the stretcher's block, Web Audio's long output path), so the lead runs that much ahead of the
 * picture (`aheadS`). On every play or seek the video crawls at 1/16 speed while the lead starts
 * from the same spot, and is let go when the lead's sound arrives: a still picture for a moment,
 * then both together, nothing skipped or silent. Once running, the muted video's speed is
 * nudged to stay with the lead, so the lead's pitch never wobbles.
 *
 * Measured on the phone (scripts/measure/stretch/avsync.py), and why not otherwise:
 * - toggling the video's own sound while it plays makes its picture skip 0.23 s or freeze 0.2 s
 *   (Android times a playing video by its sound), so it stays muted throughout;
 * - its sound through Web Audio comes 0.3 s after the picture, so at 1× the video plays its own
 *   sound and nothing here runs;
 * - seeking the lead on each drift check left sentences silent (3.4 of 5 s).
 * Any failure leaves the browser's own way in place.
 */

type StretchNode = AudioWorkletNode & {
	schedule(change: { semitones?: number; output?: number }): Promise<unknown>;
	start(when?: number): Promise<unknown>;
	latency(): Promise<number>;
};

/** Web Audio's path beyond what the context reports (base and output latency), measured. */
const PATH_EXTRA_S = 0.03;
/** The slowest a video may play (Chromium's floor): the picture's "hold". */
const HOLD_RATE = 0.0625;
/** Judge the start once the lead has run this long. */
const SETTLE_MS = 500;
/** Beyond this drift the start is redone; below it, the video's speed is nudged (up to 10%) to
 *  close the gap in about a second. Under 10 ms is left alone. */
const RESTART_S = 0.4;
const NUDGE_MAX = 0.1;
const STEADY_S = 0.01;
/** Give up on a start the lead cannot make (a seek that never ends) and use the browser's way. */
const START_GIVE_UP_MS = 3000;

/** From the lead's play() to its moving, learned from the drift each start leaves (the phone
 *  ~0.25 s, a laptop ~0) and kept on the device, so the first start after opening is right. */
const DELAY_KEY = 'reader.slowdown.playDelay';
let playDelayS = (() => {
	try {
		const kept = Number(localStorage.getItem(DELAY_KEY));
		return kept > 0 && kept < 0.6 ? kept : 0.15;
	} catch {
		return 0.15;
	}
})();

type Phase = 'off' | 'holding' | 'priming' | 'settling' | 'running';

export class Slowdown {
	private context: AudioContext | null = null;
	private lead: HTMLAudioElement | null = null;
	private stretch: StretchNode | null = null;
	private gain: GainNode | null = null;
	private latency = 0;
	private failed = false;
	private building: Promise<void> | null = null;
	private rate = 1;
	private active = false;
	private phase: Phase = 'off';
	private since = 0;
	private leadFrom = 0;
	private timer: ReturnType<typeof setInterval> | undefined;

	constructor(private readonly video: HTMLMediaElement) {
		// Letting go of the held picture makes it wait a moment and play again: only a start from
		// rest starts the lead, and only a wait while running stops it.
		const fromRest = () =>
			this.active && this.phase === 'off' && !this.video.paused && this.start();
		video.addEventListener('playing', fromRest);
		video.addEventListener('seeked', fromRest);
		video.addEventListener('waiting', () => this.active && this.phase === 'running' && this.halt());
		for (const stop of ['pause', 'seeking', 'ended'])
			video.addEventListener(stop, () => this.active && this.halt());
		video.addEventListener('loadstart', () => this.lead && (this.lead.src = this.video.currentSrc));
	}

	/** Play at `rate`; only the latest call wins if they overlap while the stretcher loads.
	 *  The chosen speed stays in defaultPlaybackRate; playbackRate is held and nudged. */
	async setRate(rate: number): Promise<void> {
		this.rate = rate;
		this.video.defaultPlaybackRate = this.video.playbackRate = rate;
		if (rate >= 1 || this.failed) return this.off();
		try {
			await this.build();
		} catch (error) {
			console.warn('Slow-down falls back to the browser’s own:', error);
			this.failed = true;
		}
		if (this.rate !== rate) return;
		if (this.failed) return this.off();
		this.active = true;
		this.video.muted = true;
		this.lead!.playbackRate = rate;
		void this.stretch!.schedule({ semitones: -12 * Math.log2(rate) });
		if (!this.video.paused) this.start();
	}

	/** Seconds of wall time between the lead reading a sample and it being heard. */
	private aheadS(): number {
		const c = this.context!;
		return this.latency + (c.baseLatency || 0) + (c.outputLatency || 0) + PATH_EXTRA_S;
	}

	/** How far the lead is ahead of where it should be, in the file's time. */
	private drift(): number {
		return this.lead!.currentTime - (this.video.currentTime + this.aheadS() * this.rate);
	}

	/** Hold the picture and send the lead to the same spot. */
	private start() {
		this.silence();
		void this.context!.resume();
		this.video.playbackRate = HOLD_RATE;
		this.lead!.pause();
		this.lead!.currentTime = this.video.currentTime;
		this.enter('holding');
		clearInterval(this.timer);
		this.timer = setInterval(() => this.tick(), 20);
	}

	private enter(phase: Phase) {
		this.phase = phase;
		this.since = performance.now();
	}

	private tick() {
		const lead = this.lead!;
		const elapsed = performance.now() - this.since;
		if (this.video.paused) return;
		if (this.phase === 'holding') {
			if (lead.seeking || lead.readyState < 3) {
				if (elapsed > START_GIVE_UP_MS) this.giveUp();
				return;
			}
			this.leadFrom = lead.currentTime;
			this.playLead();
			const gain = this.gain!.gain,
				now = this.context!.currentTime;
			gain.cancelScheduledValues(now);
			gain.setTargetAtTime(1, now, 0.005);
			this.enter('priming');
		} else if (this.phase === 'priming') {
			// Let go when the lead's sound arrives, later by however far the picture crept on.
			const crept = (this.video.currentTime - this.leadFrom) / this.rate;
			if (elapsed < (playDelayS + this.aheadS() + crept) * 1000) return;
			this.video.playbackRate = this.rate;
			this.enter('settling');
		} else if (this.phase === 'settling') {
			if (elapsed < SETTLE_MS) return;
			// The start's error is the delay misjudged: learn it for the next start.
			playDelayS = Math.max(0, Math.min(0.6, playDelayS - this.drift() / this.rate));
			try {
				localStorage.setItem(DELAY_KEY, playDelayS.toFixed(3));
			} catch {
				// Blocked storage: it is learned again next time.
			}
			this.enter('running');
			this.follow();
		} else if (this.phase === 'running') this.follow();
	}

	/** Keep the muted picture with the lead by nudging its speed. */
	private follow() {
		if (this.lead!.paused || this.lead!.seeking) return;
		const drift = this.drift();
		if (Math.abs(drift) > RESTART_S) return this.start();
		const nudge = Math.abs(drift) < STEADY_S ? 0 : drift / this.rate;
		const rate = this.rate * (1 + Math.max(-NUDGE_MAX, Math.min(NUDGE_MAX, nudge)));
		if (Math.abs(rate - this.video.playbackRate) > 0.002) this.video.playbackRate = rate;
	}

	private playLead() {
		this.lead!.play().catch((error: unknown) => {
			// Interrupted by a pause is normal; refused (no tap yet) leaves the browser's way.
			if (error instanceof DOMException && error.name === 'NotAllowedError') this.giveUp();
		});
	}

	private giveUp() {
		this.failed = true;
		this.off();
	}

	private silence() {
		if (!this.gain) return;
		const now = this.context!.currentTime;
		this.gain.gain.cancelScheduledValues(now);
		this.gain.gain.setTargetAtTime(0, now, 0.005);
	}

	private halt() {
		clearInterval(this.timer);
		this.enter('off');
		this.silence();
		this.lead?.pause();
		if (this.video.playbackRate !== this.rate) this.video.playbackRate = this.rate;
	}

	private off() {
		this.active = false;
		this.halt();
		this.video.muted = false;
	}

	/** The player is going away: stop the lead and free the audio context. */
	dispose() {
		this.off();
		this.lead?.removeAttribute('src');
		void this.context?.close();
	}

	private build(): Promise<void> {
		return (this.building ??= this.load());
	}

	private async load() {
		const context = (this.context ??= new AudioContext());
		void context.resume();
		const lead = new Audio();
		lead.crossOrigin = 'anonymous';
		lead.preload = 'auto';
		lead.preservesPitch = false;
		lead.src = this.video.currentSrc;
		const { default: SignalsmithStretch } = await import('signalsmith-stretch');
		const stretch = (await SignalsmithStretch(context)) as StretchNode;
		await stretch.start();
		this.latency = await stretch.latency();
		const gain = new GainNode(context, { gain: 0 });
		context.createMediaElementSource(lead).connect(stretch);
		stretch.connect(gain).connect(context.destination);
		this.lead = lead;
		this.stretch = stretch;
		this.gain = gain;
	}
}
