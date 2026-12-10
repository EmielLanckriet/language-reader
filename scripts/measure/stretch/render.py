"""Cut test clips from an episode and render every slow-down method at every rate.

usage: render.py episode-48k.wav ctc.json outdir
Phrase boundaries are gaps of 0.5 s or more between transcript characters (VAD merges phrases under music).
Writes outdir/clips/<clip>.wav, outdir/out/<clip>__<method>__<rate>.wav and outdir/manifest.json.
Chromium's own stretcher is recorded separately (record_chromium.mjs) into the same folder.
"""
import sys, json, subprocess, pathlib, numpy as np, soundfile as sf, pylibrb

wav, ctcf, outdir = sys.argv[1:4]
out = pathlib.Path(outdir); (out / 'clips').mkdir(parents=True, exist_ok=True); (out / 'out').mkdir(exist_ok=True)
SIGNALSMITH = pathlib.Path.home() / '.cache/reader-bakeoff/stretch/signalsmith-stretch/cmd/out/stretch'
CLIPS = {'quiet': 1060, 'music': 210, 'fast': 310}   # chosen by pick_clips.py
LEN = 20
RATES = [0.6, 0.7, 0.75, 0.8, 0.85, 0.9]
x, sr = sf.read(wav, dtype='float32')
ctc = json.load(open(ctcf))
BOUNDS = [(ta + tb) / 2 for (_, ta), (_, tb) in zip(ctc, ctc[1:]) if tb - ta >= 0.5]

def snap(t):
    """Move t to the nearest phrase boundary, so no clip cuts a word."""
    return min(BOUNDS, key=lambda b: abs(b - t))

def rubberband(y, rate, engine):
    opts = pylibrb.Option.PROCESS_OFFLINE | engine | pylibrb.Option.FORMANT_PRESERVED
    s = pylibrb.RubberBandStretcher(sr, 1, opts, initial_time_ratio=1 / rate)
    n = 1 << 16
    s.set_max_process_size(n)
    for i in range(0, len(y), n): s.study(y[None, i:i + n], final=i + n >= len(y))
    got = []
    for i in range(0, len(y), n):
        s.process(y[None, i:i + n], final=i + n >= len(y))
        while s.available() > 0: got.append(s.retrieve(s.available())[0])
    while not s.is_done() or s.available() > 0:
        if s.available() > 0: got.append(s.retrieve(s.available())[0])
    return np.concatenate(got)

def signalsmith(path, dst, rate):
    subprocess.run([str(SIGNALSMITH), str(path), str(dst), f'--time={1 / rate}'], check=True, capture_output=True)

def atempo(path, dst, rate):
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', str(path), '-af', f'atempo={rate}', str(dst)], check=True)

def phrases(t0, t1):
    """Phrases inside the clip, as (start, end) seconds relative to t0: boundary to boundary."""
    cuts = [0] + [b - t0 for b in BOUNDS if t0 < b < t1] + [t1 - t0]
    return list(zip(cuts, cuts[1:]))

def with_pauses(y, segs, extra, fade=0.03):
    """Insert `extra` seconds of silence in total, after each phrase, in proportion to its length.
    Mirrors pausing the video at phrase ends: sound fades out, silence, sound fades back in."""
    lengths = np.array([b - a for a, b in segs]); share = extra * lengths / lengths.sum()
    pieces, pos, f = [], 0, int(fade * sr)
    for (a, b), pause in zip(segs, share):
        cut = int(b * sr) if b < len(y) / sr - 0.05 else None
        if cut is None or pause < 0.05: continue
        piece = y[pos:cut].copy(); piece[-f:] *= np.linspace(1, 0, f)
        if pos: piece[:f] *= np.linspace(0, 1, f)
        pieces += [piece, np.zeros(int(pause * sr), 'float32')]; pos = cut
    tail = y[pos:].copy()
    if pos: tail[:f] *= np.linspace(0, 1, f)
    return np.concatenate(pieces + [tail])

manifest = {'clips': {}, 'rates': RATES}
for name, start in CLIPS.items():
    t0 = snap(start); t1 = snap(start + LEN)
    y = x[int(t0 * sr):int(t1 * sr)]
    clip = out / 'clips' / f'{name}.wav'; sf.write(clip, y, sr, subtype='PCM_16')
    segs = phrases(t0, t1)
    manifest['clips'][name] = {'start': t0, 'end': t1, 'phrases': segs}
    dur = len(y) / sr
    for r in RATES:
        o = lambda m: out / 'out' / f'{name}__{m}__{r}.wav'
        sf.write(o('rb-r3'), rubberband(y, r, pylibrb.Option.ENGINE_FINER), sr, subtype='PCM_16')
        sf.write(o('rb-r2'), rubberband(y, r, pylibrb.Option.ENGINE_FASTER), sr, subtype='PCM_16')
        signalsmith(clip, o('signalsmith'), r)
        atempo(clip, o('atempo'), r)
        sf.write(o('pauses'), with_pauses(y, segs, dur * (1 / r - 1)), sr, subtype='PCM_16')
        if r < 0.9:  # mild stretch, the rest of the slow-down as pauses
            z = rubberband(y, 0.9, pylibrb.Option.ENGINE_FINER)
            sf.write(o('r3-0.9+pauses'), with_pauses(z, [(a / 0.9, b / 0.9) for a, b in segs], dur * (1 / r - 1 / 0.9)), sr, subtype='PCM_16')
    print(name, f'{t0:.2f}-{t1:.2f}', len(segs), 'phrases')
json.dump(manifest, open(out / 'manifest.json', 'w'), indent=1)
