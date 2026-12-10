"""Where are the pauses that a gap-only slow-down (#68) could stretch, and how much do they give?

usage: boundaries.py subs.zh-Hans.vtt vad.json punct-model-dir [sample]
The subtitles carry no punctuation, so each line end is punctuated by the xlm-roberta model
(sentence end 。？, clause end ，、, or none = the sentence runs on into the next line). Every VAD
silence is then placed: at a line end (by class), inside a line, or away from any subtitle.
Prints the silence per class and the overall rate a gap-only slow-down reaches from each.
"""
import sys, re, json, random, numpy as np, onnxruntime as ort, yaml
from sentencepiece import SentencePieceProcessor

vtt, vadf, mdir = sys.argv[1:4]
SAMPLE = int(sys.argv[4]) if len(sys.argv) > 4 else 0

def t(s):
    h, m, x = s.split(':'); return int(h) * 3600 + int(m) * 60 + float(x)

cues = []
for block in re.split(r'\n\n+', open(vtt).read()):
    m = re.search(r'([\d:.]+) --> ([\d:.]+)[^\n]*\n(.+)', block, re.S)
    if m: cues.append((t(m[1]), t(m[2]), m[3].strip().replace('\n', ' ')))

# --- punctuate line ends: each cue (split at its spaces) is encoded on its own, so no subword
# spans a line end; windows of 24 cues, each line end judged in the window that centres it.
sp = SentencePieceProcessor(f'{mdir}/sp.model')
cfg = yaml.safe_load(open(f'{mdir}/config.yaml'))
post = cfg['post_labels']
sess = ort.InferenceSession(f'{mdir}/model.int8.onnx')
pieces = [[sp.EncodeAsIds(p) for p in c[2].split(' ') if p] for c in cues]
label = [None] * len(cues)
W, S = 24, 8
for w0 in range(0, len(cues), S):
    ids, ends = [sp.bos_id()], {}
    for i in range(w0, min(w0 + W, len(cues))):
        for p in pieces[i]: ids += p
        ends[i] = len(ids) - 1
    ids.append(sp.eos_id())
    _, pp, _, sbd = sess.run(None, {'input_ids': np.array([ids])})
    lo = w0 + (W - S) // 2 if w0 else 0
    for i, k in ends.items():
        if lo <= i < lo + S or (label[i] is None):
            p = post[pp[0][k]]
            label[i] = 'sentence' if p in '。？.?' or sbd[0][k] else 'clause' if p in '，、,' else 'none'

# --- place every VAD silence
vad = json.load(open(vadf))
gaps = [(a[1], b[0]) for a, b in zip(vad, vad[1:])]
def where(g0, g1):
    mid = (g0 + g1) / 2
    for i, (s, e, _) in enumerate(cues):
        if s + 0.25 < mid < e - 0.25: return 'inside line'
    # nearest line end within 0.6 s of the silence (subtitle times are not on the voice)
    best = min(range(len(cues) - 1), key=lambda i: abs(mid - (cues[i][1] + cues[i + 1][0]) / 2))
    e, s = cues[best][1], cues[best + 1][0]
    if g0 - 0.6 <= e and g1 + 0.6 >= s: return 'end: ' + label[best]
    return 'no subtitle'
cls = [where(*g) for g in gaps]
dur = np.array([b - a for a, b in gaps])
dialogue = dur < 5                      # longer = scene/music breaks, as in the earlier count
speech = sum(b - a for a, b in vad)
span = speech + dur[dialogue].sum()

print(f'{len(cues)} lines; line ends: ' + ', '.join(f'{k} {label.count(k)}' for k in ('sentence', 'clause', 'none')))
print(f'dialogue {span:.0f} s, speech {speech / span:.0%}; silences under 5 s by place (count, seconds, count ≥ 0.2 s):')
for k in sorted(set(cls)):
    m = dialogue & (np.array(cls) == k)
    print(f'  {k:16} {m.sum():4d}  {dur[m].sum():6.0f} s  {(m & (dur >= .2)).sum():4d}')

def rate(use, cap_sentence, g=6.0):
    """Speech at 1×; each used silence ≥ 0.2 s gains min((g-1)·silence, cap), clause ends half the cap."""
    add = 0.0
    for k, d, dl in zip(cls, dur, dialogue):
        if dl and k in use and d >= .2:
            add += min((g - 1) * d, cap_sentence / (2 if k == 'end: clause' else 1))
    return span / (span + add), add
print('\noverall rate with speech at 1× (sentence cap; clause ends get half):')
sets = {'every silence ≥ 0.2 s': set(cls) - {'no subtitle'} | {'no subtitle'},
        'all line ends': {'end: sentence', 'end: clause', 'end: none'},
        'sentence + clause ends': {'end: sentence', 'end: clause'},
        'sentence ends only': {'end: sentence'}}
for cap in (1.0, 1.5, 2.0, 3.0):
    print(f'  cap {cap} s: ' + '; '.join(f'{n} {rate(u, cap)[0]:.2f}' for n, u in sets.items()))

if SAMPLE:
    random.seed(1)
    print('\nsample of line ends (line | label | next line):')
    for i in sorted(random.sample(range(len(cues) - 1), SAMPLE)):
        print(f'  {cues[i][2]} | {label[i]} | {cues[i + 1][2]}')
