"""Record Chromium's own slow-down (what <video>.playbackRate does in the app) for every clip and rate.

usage: record_chromium.py outdir [live]   (outdir holds clips/ and manifest.json from render.py)
With "live": the element plays with preservesPitch off (slower and lower) and Signalsmith Stretch
(SignalsmithStretch.mjs in outdir) shifts the pitch back up live: the chain the app would use.
Serves a page to headless Chrome that plays each clip through <audio> at a rate, taps the element's
output with Web Audio (after Chromium's WSOLA stretcher), and POSTs the samples back.
Writes outdir/out/<clip>__chromium__<rate>.wav; rate 1.0 is a check of the capture path itself.
"""
import sys, json, pathlib, subprocess, threading, os, signal, numpy as np, soundfile as sf
from http.server import HTTPServer, SimpleHTTPRequestHandler
from functools import partial

out = pathlib.Path(sys.argv[1]).resolve()
live = len(sys.argv) > 2 and sys.argv[2] == 'live'
METHOD = 'live-signalsmith' if live else 'chromium'
manifest = json.load(open(out / 'manifest.json'))
jobs = [[f'{c}', r] for c in manifest['clips'] for r in manifest['rates'] + [1.0]]
done = threading.Event()

PAGE = """<!doctype html><script type=module>
import SignalsmithStretch from "./SignalsmithStretch.mjs";
const jobs = %s, live = %s;
const worklet = `registerProcessor('tap', class extends AudioWorkletProcessor {
  process(inputs) { const ch = inputs[0][0]; if (ch) this.port.postMessage(ch.slice()); return true; }
});`;
async function record(ctx, clip, rate) {
  const a = new Audio('clips/' + clip + '.wav'); a.preservesPitch = true;
  await new Promise(r => a.addEventListener('canplaythrough', r, { once: true }));
  a.playbackRate = rate;
  const src = ctx.createMediaElementSource(a), tap = new AudioWorkletNode(ctx, 'tap');
  let head = src, latency = 0;
  if (live) {
    a.preservesPitch = false;
    const st = await SignalsmithStretch(ctx);
    st.schedule({ semitones: -12 * Math.log2(rate) }); st.start();
    latency = await st.latency();
    src.connect(st); head = st;
  }
  const chunks = []; let started = false;
  tap.port.onmessage = e => { if (started) chunks.push(e.data); };
  head.connect(tap); tap.connect(ctx.destination);
  started = true; await a.play();
  await new Promise(r => a.addEventListener('ended', r, { once: true }));
  await new Promise(r => setTimeout(r, 300));
  src.disconnect(); head.disconnect(); tap.disconnect();
  const n = chunks.reduce((s, c) => s + c.length, 0), all = new Float32Array(n);
  let o = 0; for (const c of chunks) { all.set(c, o); o += c.length; }
  await fetch('/save?clip=' + clip + '&rate=' + rate + '&sr=' + ctx.sampleRate + '&lat=' + latency, { method: 'POST', body: all.buffer });
}
(async () => {
  const ctx = new AudioContext({ sampleRate: 48000 });
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([worklet], { type: 'text/javascript' })));
  await ctx.resume();
  const clips = [...new Set(jobs.map(j => j[0]))];
  for (const c of clips) await Promise.all(jobs.filter(j => j[0] === c).map(j => record(ctx, c, j[1])));
  await fetch('/done', { method: 'POST' });
})().catch(e => fetch('/error', { method: 'POST', body: String(e) }));
</script>""" % (json.dumps(jobs), json.dumps(live))

class H(SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        if self.path == '/':
            b = PAGE.encode(); self.send_response(200); self.send_header('Content-Type', 'text/html')
            self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
        else: super().do_GET()
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
        if self.path.startswith('/save'):
            q = dict(p.split('=') for p in self.path.split('?')[1].split('&'))
            y = np.frombuffer(body, 'float32')
            nz = np.flatnonzero(np.abs(y) > 0)
            y = y[nz[0]:nz[-1] + 1] if len(nz) else y  # drop the zeros before the element started and after it ended
            sf.write(out / 'out' / f"{q['clip']}__{METHOD}__{q['rate']}.wav", y, int(q['sr']), subtype='PCM_16')
            print('saved', METHOD, 'latency', q.get('lat'), q['clip'], q['rate'], f'{len(y) / int(q["sr"]):.2f}s', flush=True)
        elif self.path == '/error': print('ERROR', body.decode(), flush=True); done.set()
        else: done.set()
        self.send_response(200); self.end_headers()

srv = HTTPServer(('127.0.0.1', 0), partial(H, directory=str(out)))
threading.Thread(target=srv.serve_forever, daemon=True).start()
port = srv.server_address[1]
chrome = subprocess.Popen(['google-chrome', '--headless=new', '--autoplay-policy=no-user-gesture-required',
                           f'--user-data-dir={out}/chrome-profile', '--no-first-run', f'http://127.0.0.1:{port}/'],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
ok = done.wait(900)
os.kill(chrome.pid, signal.SIGTERM); chrome.wait()
print('done' if ok else 'timed out')
