"""#68, third test: slow the end of each line, never the start of the next one.

usage: render_final.py stretch-dir episode-48k.wav subs.vtt vad.json name=MM:SS ...
Writes stretch-dir/final/{clips,out}, manifest.json and screens.json for listen.py.

The second test stretched only pauses of 0.36 s or more, the ones the reader already finds long
enough; the first stretched short ones in a 0.2 s window centred on the boundary, which reached
into the next line and peaked at 6–11×. Here every line end gets ADD seconds:
- the next line's onset (VAD start between the line end and the next cue, else the cue start) is
  guarded: from GUARD before it, 1×;
- the slowing fills a window ending at the guard, at least WINDOW long, over the end of the line
  and any pause, deepest at 75% of it (speakers lengthen a phrase's last syllable), back to 1× at
  the guard;
- the stretch never exceeds MAX_STRETCH; if the time does not fit, the window starts earlier, but
  not in a line's first 0.15 s or before the previous window's end; what still does not fit is
  dropped and reported.
Versions: final, and uniform (even Signalsmith slow-down as long as final). Each passage is heard
first in one version only (listen.py's `first`), rated for following, then compared.
"""
import sys, re, json, random, subprocess, pathlib, numpy as np, soundfile as sf

root, wav, vtt, vadf = pathlib.Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]
WANT = {k: int(v.split(':')[0]) * 60 + int(v.split(':')[1]) for k, v in (a.split('=') for a in sys.argv[5:])}
VARMAP, STRETCH = root / 'varmap', root / 'signalsmith-stretch/cmd/out/stretch'
out = root / 'final'; (out / 'clips').mkdir(parents=True, exist_ok=True); (out / 'out').mkdir(exist_ok=True)
ADD, LEN, GUARD, WINDOW, MAX_STRETCH = 0.5, 20, 0.05, 0.7, 2.5
P = np.log(0.5) / np.log(0.75)                     # u**P = 0.5 at u = 0.75: the peak of sin²(π·u**P)
SHAPE = np.mean(np.sin(np.pi * np.linspace(0, 1, 10001) ** P) ** 2)   # its mean over the window

def t(s):
    h, m, x = s.split(':'); return int(h) * 3600 + int(m) * 60 + float(x)
cues = [(t(a), t(b)) for a, b in re.findall(r'([\d:.]+) --> ([\d:.]+)', open(vtt).read())]
vad = json.load(open(vadf))

def clip_edges(w0):
    """The window's lines, cut in the VAD silence before the first and after the last."""
    inw = [c for c in cues if c[0] >= w0 and c[1] <= w0 + LEN]
    first, last = inw[0][0], inw[-1][1]
    before = [b for a, b in vad if b <= first + 0.05]
    c0 = (max(before[-1], first - 1.0) + first) / 2 if before else first - 0.3
    after = [a for a, b in vad if a >= last]
    speaking = [b for a, b in vad if a < last < b]
    end = speaking[0] if speaking else last
    nxt = [a for a in after if a > end]
    c1 = (end + min(nxt[0], end + 1.0)) / 2 if nxt else end + 0.3
    return c0, c1

def regions(c0, c1):
    """Per line end: (window start, guard) clip-relative and the seconds it can take."""
    found, prev_end = [], 0.0
    for (s0, e0), (s1, e1) in zip(cues, cues[1:]):
        if not (c0 + 0.3 < e0 and s1 < c1 - 0.3): continue
        onsets = [a for a, b in vad if e0 - 0.1 <= a <= s1 + 0.15]
        guard = min(onsets + [s1]) - GUARD - c0
        need = ADD / ((MAX_STRETCH - 1) * SHAPE)        # shortest window that fits ADD under the cap
        a = guard - max(WINDOW, need)
        a = max(a, s0 - c0 + 0.15, prev_end)
        L = guard - a
        if L <= 0.05: continue
        add = min(ADD, (MAX_STRETCH - 1) * SHAPE * L)
        found.append((a, guard, add)); prev_end = guard
    return found

def time_map(n, sr, parts):
    """(output sample, input sample) points: 1× outside the windows, the skewed curve inside."""
    step = sr // 200
    xs = np.arange(0, n + step, step).clip(max=n).astype(float)
    speed = np.ones(len(xs))
    for a, g, add in parts:
        L = g - a; k = add / (L * SHAPE)
        u = (xs / sr - a) / L; inside = (u >= 0) & (u <= 1)
        speed[inside] += k * np.sin(np.pi * u[inside] ** P) ** 2
    outs = np.concatenate([[0], np.cumsum((speed[1:] + speed[:-1]) / 2 * np.diff(xs))])
    return np.stack([outs.round(), xs], 1), speed.max()

x, sr = sf.read(wav, dtype='float32')
x = x if x.ndim == 1 else x.mean(1)
manifest, screens = {}, []
for name, w0 in WANT.items():
    c0, c1 = clip_edges(w0)
    cut = x[int(c0 * sr):int(c1 * sr)].copy()
    fade = int(0.02 * sr); cut[:fade] *= np.linspace(0, 1, fade); cut[-fade:] *= np.linspace(1, 0, fade)
    src = out / 'clips' / f'{name}.wav'; sf.write(src, cut, sr, subtype='PCM_16')
    y, _ = sf.read(src, dtype='float32')
    parts = regions(c0, c1)
    m, peak = time_map(len(y), sr, parts)
    mapfile = out / f'{name}.map'; np.savetxt(mapfile, m, fmt='%d')
    subprocess.run([str(VARMAP), str(src), str(out / 'out' / f'{name}__final__{ADD:g}.wav'), str(mapfile)], check=True, capture_output=True)
    final_len = sf.info(out / 'out' / f'{name}__final__{ADD:g}.wav').frames
    rate = len(y) / final_len
    subprocess.run([str(STRETCH), str(src), str(out / 'out' / f'{name}__uniform__{ADD:g}.wav'), f'--time={1 / rate}'], check=True, capture_output=True)
    manifest[name] = {'start': round(c0, 3), 'end': round(c1, 3),
                      'parts': [{'start': round(a, 3), 'guard': round(g, 3), 'add': round(d, 3)} for a, g, d in parts]}
    short = [round(d, 2) for _, _, d in parts if d < ADD - 0.01]
    print(f'{name} {c0:.2f}-{c1:.2f}: {len(parts)} line ends, +{sum(d for *_, d in parts):.1f}s, peak stretch {peak:.2f}×, '
          f'uniform at {rate:.2f}×' + (f'; short of {ADD}s at {len(short)}: {short}' if short else ''))
    screens.append({'clip': name, 'rate': ADD, 'versions': ['final', 'uniform']})
firsts = [['final', 'uniform'][i % 2] for i in range(len(screens))]
random.shuffle(screens)
for i, (s, f) in enumerate(zip(screens, firsts)):
    s['first'], s['label'] = f, f'Passage {i + 1}'
json.dump(manifest, open(out / 'manifest.json', 'w'), indent=1)
json.dump(screens, open(out / 'screens.json', 'w'), indent=1)
