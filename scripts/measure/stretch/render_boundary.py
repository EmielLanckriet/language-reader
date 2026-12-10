"""Render the #68 listening tests: extra time at line ends, voice at 1×.

usage: render_boundary.py stretch-dir subs.vtt vad.json [boundary|hard]
Writes stretch-dir/<set>/{clips,out}, manifest.json and screens.json for listen.py.

Each line end gets T seconds more:
- with a VAD silence there: the silence is stretched, 80 ms at each edge kept at 1×
  (Mach1: silence next to speech belongs to the speech);
- without one (lineends only): a 0.2 s window around the quietest point between the two lines.
Inside the stretched part the rate follows a Hann curve, so it eases in and out (no hard cuts).
File names write T as JavaScript prints the number (1, not 1.0): listen.py builds them in the page.

Sets:
- boundary (2026-12-10, first test): the music and fast clips of render.py, T = 0.5 and 1; versions
  lineends, gapsonly, uniform (even Signalsmith slow-down as long as lineends). Silences ≥ 0.2 s.
  Result: lineends smeared the start of speech (10/100 on fast); gapsonly and uniform 92–100.
- hard: three passages of episode 2 the reader had barely played, T = 0.5, gapsonly against uniform
  as long as gapsonly. A silence must leave 0.2 s to stretch after its edges (≥ 0.36 s), since the
  centred window of a shorter one reached the next word. Where gapsonly adds nothing (an argument
  with no pause at any line end), the original is set against uniform at UNIFORM_FALLBACK.
  Each screen is heard first in one version only (listen.py's `first`), rated for following.
"""
import sys, re, json, random, shutil, subprocess, pathlib, numpy as np, soundfile as sf

root, vtt, vadf = pathlib.Path(sys.argv[1]), sys.argv[2], sys.argv[3]
SET = sys.argv[4] if len(sys.argv) > 4 else 'boundary'
VARMAP, STRETCH = root / 'varmap', root / 'signalsmith-stretch/cmd/out/stretch'
out = root / SET; (out / 'clips').mkdir(parents=True, exist_ok=True); (out / 'out').mkdir(exist_ok=True)
EDGE, WINDOW, UNIFORM_FALLBACK = 0.08, 0.2, 0.86
if SET == 'boundary':
    CLIPS = {k: (v['start'], v['end']) for k, v in json.load(open(root / 'manifest.json'))['clips'].items()
             if k in ('music', 'fast')}
    ADDS, VERSIONS, MATCH, MIN_SILENCE = [0.5, 1.0], ['lineends', 'gapsonly'], 'lineends', 0.2
else:
    CLIPS = {'h3740': (2262.3, 2283.7), 'h2900': (1738.3, 1762.75), 'h4050': (2449.5, 2472.5)}  # edges in VAD gaps
    ADDS, VERSIONS, MATCH, MIN_SILENCE = [0.5], ['gapsonly'], 'gapsonly', WINDOW + 2 * EDGE

def t(s):
    h, m, x = s.split(':'); return int(h) * 3600 + int(m) * 60 + float(x)
cues = [(t(a), t(b)) for a, b in re.findall(r'([\d:.]+) --> ([\d:.]+)', open(vtt).read())]
vad = json.load(open(vadf))
silences = [(a[1], b[0]) for a, b in zip(vad, vad[1:])]

def regions(c0, c1, y, sr):
    """Per line end inside the clip: (start, end) of the part to stretch, clip-relative, and its kind."""
    frame = sr // 100
    rms = np.sqrt(np.convolve(y ** 2, np.ones(frame) / frame, 'same'))
    found = []
    for (s0, e0), (s1, e1) in zip(cues, cues[1:]):
        if not (c0 + 0.3 < e0 and s1 < c1 - 0.3): continue
        # Cue starts sit on the voice (median +0.01 s against VAD), cue ends ~0.18 s early; the VAD
        # alone misses whole lines under music, so its silence is clipped to the gap between lines.
        lo, hi = e0 - 0.25, max(s1, e0 + 0.05)
        cut = [(max(a, lo), min(b, hi)) for a, b in silences if min(b, hi) - max(a, lo) >= MIN_SILENCE]
        if cut:
            a, b = max(cut, key=lambda g: g[1] - g[0])
            a, b = a - c0 + EDGE, b - c0 - EDGE
            if b - a < WINDOW: a, b = (a + b - WINDOW) / 2, (a + b + WINDOW) / 2
            part = (a, b, 'silence')
        else:
            i0, i1 = int((min(e0, s1) - 0.15 - c0) * sr), int((max(e0, s1) + 0.15 - c0) * sr)
            m = (i0 + int(np.argmin(rms[i0:i1]))) / sr
            part = (m - WINDOW / 2, m + WINDOW / 2, 'no silence')
        if found and part[0] < found[-1][1]: continue   # a line shorter than the regions around it
        found.append(part)
    return found

def time_map(n, sr, parts, add):
    """(output sample, input sample) points: 1× outside the parts, Hann-shaped slowing inside."""
    step = sr // 200
    xs = np.arange(0, n + step, step).clip(max=n).astype(float)
    speed = np.ones(len(xs))   # output samples per input sample
    for a, b, _ in parts:
        L = b - a; k = 2 * add / L
        inside = (xs >= a * sr) & (xs <= b * sr)
        speed[inside] += k * np.sin(np.pi * (xs[inside] / sr - a) / L) ** 2
    outs = np.concatenate([[0], np.cumsum((speed[1:] + speed[:-1]) / 2 * np.diff(xs))])
    return np.stack([outs.round(), xs], 1)

episode = None
manifest, screens = {}, []
for name, (c0, c1) in CLIPS.items():
    src = out / 'clips' / f'{name}.wav'
    if SET == 'boundary':
        shutil.copy(root / 'clips' / f'{name}.wav', src)
    else:
        episode = episode if episode is not None else sf.read(root / 'ep2-48k.wav', dtype='float32')
        x, sr = episode
        cut = (x if x.ndim == 1 else x.mean(1))[int(c0 * sr):int(c1 * sr)].copy()
        fade = int(0.02 * sr); cut[:fade] *= np.linspace(0, 1, fade); cut[-fade:] *= np.linspace(1, 0, fade)
        sf.write(src, cut, sr, subtype='PCM_16')
        inside = [round(e, 2) for e in (c0, c1) if any(a < e < b for a, b in vad)]
        if inside: print(f'  warning: {name} edge inside VAD speech at {inside}')
    y, sr = sf.read(src, dtype='float32')
    parts = regions(c0, c1, y, sr)
    manifest[name] = {'start': c0, 'end': c1,
                      'parts': [{'start': round(a, 3), 'end': round(b, 3), 'kind': k} for a, b, k in parts]}
    for add in ADDS:
        lens = {}
        for version in VERSIONS:
            use = parts if version == 'lineends' else [p for p in parts if p[2] == 'silence']
            m = time_map(len(y), sr, use, add)
            mapfile = out / f'{name}__{version}__{add:g}.map'
            np.savetxt(mapfile, m, fmt='%d')
            dst = out / 'out' / f'{name}__{version}__{add:g}.wav'
            subprocess.run([str(VARMAP), str(src), str(dst), str(mapfile)], check=True, capture_output=True)
            lens[version] = sf.info(dst).frames
        rate = len(y) / lens[MATCH]
        if rate > 0.99: rate = UNIFORM_FALLBACK
        subprocess.run([str(STRETCH), str(src), str(out / 'out' / f'{name}__uniform__{add:g}.wav'), f'--time={1 / rate}'],
                       check=True, capture_output=True)
        versions = VERSIONS + ['uniform']
        if SET == 'boundary':
            screens.append({'clip': name, 'rate': add, 'label': f'+{add} s at each line end', 'versions': versions})
        else:
            if lens['gapsonly'] == len(y):   # nothing to stretch: the feature gives the original
                versions = ['original', 'uniform']
                shutil.copy(src, out / 'out' / f'{name}__original__{add:g}.wav')
            screens.append({'clip': name, 'rate': add, 'label': f'Passage {len(screens) + 1}', 'versions': versions})
        kinds = [p[2] for p in parts]
        print(f'{name} +{add}s: {len(parts)} line ends ({kinds.count("silence")} with a silence to stretch); '
              + ', '.join(f'{v} {lens[v] / sr:.1f}s' for v in VERSIONS) + f' from {len(y) / sr:.1f}s; uniform at {rate:.2f}×')
if SET == 'hard':   # which version each passage is first heard in: alternate, in random order
    firsts = [s['versions'][i % 2] for i, s in enumerate(screens)]
    random.shuffle(screens)
    for i, (s, f) in enumerate(zip(screens, firsts)):
        s['first'] = f if f in s['versions'] else s['versions'][0]
        s['label'] = f'Passage {i + 1}'
json.dump(manifest, open(out / 'manifest.json', 'w'), indent=1)
json.dump(screens, open(out / 'screens.json', 'w'), indent=1)
