"""Blind listening test: per clip and rate, rate unlabeled slow-down versions side by side.

usage: listen.py outdir [port]   then open http://127.0.0.1:<port>/ (default 8731)
Each screen: one clip at one rate, the versions shuffled with hidden names, the original as reference.
Rate each version's sound 0-100 (100 = as clean as the original) and pick the one you would watch with.
Ratings are appended to outdir/ratings.jsonl as each screen is submitted, so a stop loses nothing.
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
  app.innerHTML = `<h2>Screen ${i + 1} of ${screens.length}: speed ${s.rate}×</h2>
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
