"""Rank 20 s windows of an episode by speech density, background level and speaking rate.
usage: pick_clips.py episode.wav vad.json ctc.json"""
import sys, json, numpy as np, soundfile as sf
wav, vadf, ctcf = sys.argv[1:4]
x, sr = sf.read(wav, dtype='float32')
vad = json.load(open(vadf)); ctc = json.load(open(ctcf))
hop = sr // 100
rms = np.sqrt(np.convolve(x**2, np.ones(hop)/hop, 'valid')[::hop])  # 10 ms frames
speech = np.zeros(len(rms), bool)
for a, b in vad: speech[int(a*100):int(b*100)] = True
W = 20
rows = []
for s in range(60, int(len(x)/sr) - W, 5):
    f = slice(s*100, (s+W)*100)
    sp = speech[f]; r = rms[f]
    if sp.mean() < 0.6 or (~sp).sum() < 50: continue
    bg = np.median(r[~sp]) / (np.median(r[sp]) + 1e-9)
    chars = sum(1 for _, t in ctc if s <= t < s+W)
    rows.append((s, sp.mean(), 20*np.log10(bg+1e-9), chars / (sp.mean()*W)))
rows = np.array(rows)
for name, key, rev in [('quiet', 2, False), ('music/noisy', 2, True), ('fast', 3, True)]:
    print(name)
    for r in sorted(rows, key=lambda r: r[key], reverse=rev)[:5]:
        print(f'  start {int(r[0]):5d}s speech {r[1]:.2f} bg {r[2]:6.1f} dB  {r[3]:.1f} chars/s')
