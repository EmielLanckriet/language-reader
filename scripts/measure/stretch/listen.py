"""Blind listening test: per clip and rate, rate unlabeled slow-down versions side by side.

usage: listen.py outdir [port]   then open http://127.0.0.1:<port>/ (default 8731)
Each screen: one clip at one rate, the versions shuffled with hidden names, the original as reference.
Rate each version's sound 0-100 (100 = as clean as the original) and pick the one you would watch with.
Ratings are appended to outdir/ratings.jsonl as each screen is submitted, so a stop loses nothing.
An outdir/screens.json (from render_boundary.py) replaces the default screens: clip, rate, label, versions.
"""
import sys, json, random, pathlib
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from functools import partial

out = pathlib.Path(sys.argv[1]).resolve()
port = int(sys.argv[2]) if len(sys.argv) > 2 else 8731
METHODS = ['chromium', 'rb-r3', 'signalsmith', 'pauses', 'r3-0.9+pauses']
RATES = [0.6, 0.75, 0.9]
CLIPS = ['quiet', 'music', 'fast']
rng = random.Random()
screens = []
if (out / 'screens.json').exists():
    screens = json.load(open(out / 'screens.json'))
    for s in screens: rng.shuffle(s['versions'])
else:
    for clip in CLIPS:
        for rate in RATES:
            vs = [m for m in METHODS if (out / 'out' / f'{clip}__{m}__{rate}.wav').exists()]
            rng.shuffle(vs)
            screens.append({'clip': clip, 'rate': rate, 'versions': vs})
    rng.shuffle(screens)
done = set()
if (out / 'ratings.jsonl').exists():
    done = {(r['clip'], r['rate']) for r in map(json.loads, open(out / 'ratings.jsonl'))}
screens = [s for s in screens if (s['clip'], s['rate']) not in done]

PAGE = r"""<!doctype html><meta charset=utf-8><title>Slow-down listening test</title>
<style>
body{font:16px system-ui;max-width:760px;margin:2rem auto;padding:0 1rem;color:#222}
.v{display:flex;align-items:center;gap:1rem;padding:.6rem 0;border-bottom:1px solid #eee}
.v button{width:7rem}.v input[type=range]{flex:1}.v output{width:2.5rem;text-align:right}
.muted{color:#777;font-size:.9rem} #next{margin-top:1.2rem;font-size:1.05rem;padding:.4rem 1.2rem}
</style>
<h1>Slow-down listening test</h1>
<p class=muted>Listen to each version as long as you like. Rate how clean it sounds next to the original
(100 = as clean, 0 = unusable), then pick the one you would watch with. Names are hidden and shuffled.</p>
<div id=app></div>
<script>
const screens = %s;
let i = 0, audio = new Audio(), playing = null;
function play(src, btn) {
  if (playing === btn) { audio.pause(); btn.textContent = btn.dataset.label; playing = null; return; }
  if (playing) playing.textContent = playing.dataset.label;
  audio.src = src; audio.play(); playing = btn; btn.textContent = 'Stop';
  audio.onended = () => { btn.textContent = btn.dataset.label; playing = null; };
}
function render() {
  const app = document.getElementById('app');
  if (i >= screens.length) { app.innerHTML = '<h2>All done. Thank you.</h2>'; return; }
  const s = screens[i];
  if (s.first) return firstHearing(app, s);
  app.innerHTML = `<h2>Screen ${i + 1} of ${screens.length}: ${s.label || 'speed ' + s.rate + '×'}</h2>
    <div class=v><button data-label="Original 1×">Original 1×</button><span class=muted>reference, normal speed</span></div>` +
    s.versions.map((m, k) => `<div class=v>
      <button data-label="${'ABCDE'[k]}">${'ABCDE'[k]}</button>
      <input type=range min=0 max=100 value=50 data-m="${m}" oninput="this.nextElementSibling.value=this.value;this.dataset.moved=1">
      <output>50</output>
      <label><input type=radio name=pick value="${m}"> watch with</label></div>`).join('') +
    `<p><label>Note (optional): <input id=note size=50></label></p><button id=next>Next</button>`;
  const btns = app.querySelectorAll('.v button');
  btns[0].onclick = () => play(`clips/${s.clip}.wav`, btns[0]);
  s.versions.forEach((m, k) => btns[k + 1].onclick = () => play(`out/${s.clip}__${m}__${s.rate}.wav`, btns[k + 1]));
  document.getElementById('next').onclick = async () => {
    const pick = app.querySelector('input[name=pick]:checked');
    const unmoved = [...app.querySelectorAll('input[type=range]')].filter(r => !r.dataset.moved).length;
    if (!pick || (unmoved && !confirm(unmoved + ' slider(s) still at 50. Keep them?'))) { if (!pick) alert('Pick one to watch with.'); return; }
    audio.pause(); playing = null;
    const scores = Object.fromEntries([...app.querySelectorAll('input[type=range]')].map(r => [r.dataset.m, +r.value]));
    const order = s.versions;
    await fetch('/rate', { method: 'POST', body: JSON.stringify({ clip: s.clip, rate: s.rate, scores, pick: pick.value, order, note: document.getElementById('note').value }) });
    i++; render(); scrollTo(0, 0);
  };
}
// A passage new to the listener is heard fresh only once: first in one version alone, rated for
// following; then the original and every version, for a pick.
function firstHearing(app, s) {
  const file = m => m === 'original' ? `clips/${s.clip}.wav` : `out/${s.clip}__${m}__${s.rate}.wav`;
  if (s.follow === undefined) {
    app.innerHTML = `<h2>Screen ${i + 1} of ${screens.length}: ${s.label}</h2>
      <p>A passage you have not heard yet. Play it once, as you would while watching, then say how well you could follow it.</p>
      <div class=v><button data-label="Play">Play</button></div>
      <div class=v><span>Followed</span><input type=range min=0 max=100 value=50 oninput="this.nextElementSibling.value=this.value;this.dataset.moved=1"><output>50</output></div>
      <p class=muted>0 = lost it, 100 = understood all of it</p><button id=next>Next</button>`;
    const b = app.querySelector('.v button');
    b.onclick = () => play(file(s.first), b);
    document.getElementById('next').onclick = () => {
      const r = app.querySelector('input[type=range]');
      if (!r.dataset.moved && !confirm('Slider still at 50. Keep it?')) return;
      audio.pause(); playing = null; s.follow = +r.value; render();
    };
    return;
  }
  const vs = ['original', ...s.versions.filter(m => m !== 'original')];
  if (!s.shown) {
    for (let a = vs.length - 1; a > 0; a--) { const b = Math.floor(Math.random() * (a + 1)); [vs[a], vs[b]] = [vs[b], vs[a]]; }
    s.shown = vs;
  }
  app.innerHTML = `<h2>Screen ${i + 1} of ${screens.length}: ${s.label}, compared</h2>
    <p>Now all versions of the same passage, one of them the one you just heard. Which would you rather follow it with?</p>` +
    s.shown.map((m, k) => `<div class=v><button data-label="${'ABC'[k]}">${'ABC'[k]}</button>
      <label><input type=radio name=pick value="${m}"> rather this one</label></div>`).join('') +
    `<p><label>Note (optional): <input id=note size=50></label></p><button id=next>Next</button>`;
  app.querySelectorAll('.v button').forEach((b, k) => b.onclick = () => play(file(s.shown[k]), b));
  document.getElementById('next').onclick = async () => {
    const pick = app.querySelector('input[name=pick]:checked');
    if (!pick) { alert('Pick one.'); return; }
    audio.pause(); playing = null;
    await fetch('/rate', { method: 'POST', body: JSON.stringify({ clip: s.clip, rate: s.rate, first: s.first, follow: s.follow,
      pick: pick.value, order: s.shown, note: document.getElementById('note').value }) });
    i++; render(); scrollTo(0, 0);
  };
}
render();
</script>"""

class H(SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        if self.path == '/':
            b = (PAGE % json.dumps(screens)).encode()
            self.send_response(200); self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
        else: super().do_GET()
    def do_POST(self):
        r = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        with open(out / 'ratings.jsonl', 'a') as f: f.write(json.dumps(r, ensure_ascii=False) + '\n')
        print('rated', r['clip'], r['rate'], 'pick', r['pick'], flush=True)
        self.send_response(200); self.end_headers()

print(f'{len(screens)} screens to go: http://127.0.0.1:{port}/', flush=True)
ThreadingHTTPServer(('127.0.0.1', port), partial(H, directory=str(out))).serve_forever()
