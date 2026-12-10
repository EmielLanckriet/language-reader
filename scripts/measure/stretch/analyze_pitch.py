"""How well each slow-down keeps the pitch contour (the carrier of Mandarin tones).

usage: analyze_pitch.py outdir
For every stretched file, tracks F0 (Praat autocorrelation, 10 ms) and compares it with the original
clip's F0 laid onto the slower timeline (t / rate). Pause renders are skipped: their speech is the
original, untouched. Reported per method and rate, pooled over clips:
  cents   median |F0 error| on frames voiced in both
  >1st    share of those frames off by more than a semitone (a tone-relevant error)
  lost    share of the original's voiced frames that came out unvoiced (broken syllables)
  jumps   F0 jumps > 1 semitone, minus the original's count, per second of the original's voicing (warble)
"""
import sys, json, glob, pathlib, collections, numpy as np, parselmouth

out = pathlib.Path(sys.argv[1])
manifest = json.load(open(out / 'manifest.json'))
STEP = 0.01

def f0(path):
    p = parselmouth.Sound(str(path)).to_pitch_ac(time_step=STEP, pitch_floor=75, pitch_ceiling=500)
    v = p.selected_array['frequency']; return p.xs(), np.where(v > 0, v, np.nan)

def jumps(v):
    """Count of frame-to-frame F0 jumps over a semitone. A stretched contour moves more slowly per frame,
    so a smooth glide never counts; only breaks do."""
    return np.nansum(np.abs(1200 * np.log2(v[1:] / v[:-1])) > 100)

ref = {c: f0(out / 'clips' / f'{c}.wav') for c in manifest['clips']}
rows = collections.defaultdict(list)
for path in sorted(glob.glob(str(out / 'out' / '*.wav'))):
    clip, method, rate = pathlib.Path(path).stem.split('__'); rate = float(rate)
    if 'pauses' in method or rate == 1: continue
    rt, rv = ref[clip]; t, v = f0(path)
    # the original's contour on the stretched timeline; allow ±200 ms of latency (the live chain lags about 120 ms)
    best = None
    for lag in np.arange(-0.2, 0.201, 0.01):
        rr = np.interp(t, rt / rate + lag, rv, left=np.nan, right=np.nan)
        both = np.isfinite(rr) & np.isfinite(v)
        err = np.abs(1200 * np.log2(v[both] / rr[both]))
        if best is None or np.median(err) < best[0]: best = (np.median(err), err, rr)
    med, err, rr = best
    lost = np.mean(~np.isfinite(v[np.isfinite(rr)]))
    rows[(method, rate)].append((med, np.mean(err > 100), lost, (jumps(v) - jumps(rv)) / (np.isfinite(rv).sum() * STEP)))

methods = sorted({m for m, _ in rows}); rates = sorted({r for _, r in rows})
print(f'{"method":12s} {"rate":>5s} {"cents":>6s} {">1st":>6s} {"lost":>6s} {"jumps":>6s}')
result = []
for m in methods:
    for r in rates:
        a = np.mean(rows[(m, r)], axis=0)
        result.append({'method': m, 'rate': r, 'cents': a[0], 'over_semitone': a[1], 'lost': a[2], 'extra_jumps_per_s': a[3]})
        print(f'{m:12s} {r:5.2f} {a[0]:6.1f} {a[1]:6.1%} {a[2]:6.1%} {a[3]:6.2f}')
json.dump(result, open(out / 'pitch.json', 'w'), indent=1)
