"""Lip-sync check for src/lib/media/slowdown.ts: how far the sound trails the picture.

usage: avsync.py dir [phone CDP_PORT [gaps]]   (dir holds flash-beep.mp4: a white flash and a 1 kHz
       beep each second, made with -movflags +faststart)
"gaps" (phone only): instead of timing, plays the video open in the app (its real, long file) at
0.7x through seeks and a pause, sampling every 50 ms whether anything is audible: the video's own
sound, or a lead that is moving and turned up, while the picture moves (a held picture waits for
the sound by design and counts as held). Prints the silent stretches. Plays aloud.
Bundles the real Slowdown and plays the video at 0.9, 0.75, 0.6 and 0.5x. Each flash is timed as
its frame is shown (requestVideoFrameCallback), each beep as it becomes audible (a tap before the
speakers, mapped to page time by getOutputTimestamp). Prints sound minus picture per beep:
positive = the sound is late. Each run pauses 0.5 s halfway, to check resyncing; a beep right
after a start is not heard (the lead starts ahead) and shows as a miss.
Without "phone" it runs in headless Chrome. With "phone" it runs inside the app's page on the
phone (adb forward to CDP_PORT already set up): the files come from this laptop through adb
reverse, the beeps are played aloud, and the page is reloaded afterwards.
"""
import sys, json, pathlib, subprocess, threading, os, signal
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from functools import partial

d = pathlib.Path(sys.argv[1]).resolve()
phone = len(sys.argv) > 3 and sys.argv[2] == 'phone'
repo = pathlib.Path(__file__).resolve().parents[3]
ADB = str(pathlib.Path.home() / 'Android/Sdk/platform-tools/adb')
PORT = 8761
subprocess.run(['npx', 'esbuild', str(repo / 'src/lib/media/slowdown.ts'), '--bundle', '--format=esm',
                '--splitting', f'--outdir={d}/bundle', '--log-level=warning'], check=True, cwd=repo)
done = threading.Event(); results = []

TEST = r"""
const base = new URL('.', import.meta.url).href, post = (path, body) => fetch(base + path, { method: 'POST', body });
const step = (x) => (window.__avsync = x);
try {
const beeps = [], flashes = [];
// Every connection to the speakers goes through a tap that notes when a beep becomes audible.
const connect = AudioNode.prototype.connect;
AudioNode.prototype.connect = function (target, ...rest) {
  if (target instanceof AudioDestinationNode) {
    const ctx = target.context, tap = ctx.createScriptProcessor(1024, 2, 2);
    let quiet = 99;
    tap.onaudioprocess = (e) => {
      const ch = e.inputBuffer.getChannelData(0);
      for (let c = 0; c < 2; c++) e.outputBuffer.getChannelData(c).set(e.inputBuffer.getChannelData(c));
      for (let i = 0; i < ch.length; i += 64) {
        let en = 0; for (let k = i; k < i + 64; k++) en += ch[k] * ch[k]; en = Math.sqrt(en / 64);
        // onset at ~75% of the beep level (sine at amplitude 1/8: RMS 0.088); quiet = under 0.05
        if (en > 0.065 && quiet > 200) { const ts = ctx.getOutputTimestamp();
          beeps.push(ts.performanceTime + (e.playbackTime + i / ctx.sampleRate - ts.contextTime) * 1000); }
        quiet = en > 0.05 ? 0 : quiet + 1;
      }
    };
    connect.call(this, tap); connect.call(tap, target); return target;
  }
  return connect.call(this, target, ...rest);
};
const v = document.createElement('video');
Object.assign(v, { crossOrigin: 'anonymous', playsInline: true, src: base + 'flash-beep.mp4' });
v.style.cssText = 'position:fixed;left:0;top:0;width:80px;height:60px;z-index:99999';
document.body.append(v);
const g = Object.assign(document.createElement('canvas'), { width: 8, height: 8 }).getContext('2d', { willReadFrequently: true });
let lit = false;
const frame = (now, meta) => { g.drawImage(v, 0, 0, 8, 8); const b = g.getImageData(0, 0, 8, 8).data[0];
  if (b > 128 && !lit) flashes.push(meta.expectedDisplayTime); lit = b > 128; v.requestVideoFrameCallback(frame); };
v.requestVideoFrameCallback(frame);
step('import'); const { Slowdown } = await import(base + 'bundle/slowdown.js');
const s = new Slowdown(v);
step('canplay'); await new Promise((r) => v.readyState >= 2 ? r() : v.addEventListener('canplay', r, { once: true }));
const out = {};
for (const rate of [0.9, 0.75, 0.6, 0.5]) {
  step('setRate ' + rate); await s.setRate(rate);
  beeps.length = flashes.length = 0; v.currentTime = 0.5;
  const phases = []; const enter = s.enter.bind(s); const t0 = performance.now(); s.enter = (p) => { phases.push(p[0] + Math.round(performance.now() - t0)); enter(p); };
  for (const e of ['playing', 'waiting', 'pause', 'seeking', 'seeked']) v.addEventListener(e, () => phases.push(e + Math.round(performance.now() - t0)));
  const drifts = []; const dt = setInterval(() => ['settling', 'running'].includes(s.phase) && drifts.push((s.phase === 'settling' ? 's' : '') + Math.round(s.drift() * 1000)), 100);
  step('seek ' + rate); await new Promise((r) => v.addEventListener('seeked', r, { once: true }));
  step('play ' + rate); await v.play(); await new Promise((r) => setTimeout(r, 3500)); v.pause();
  await new Promise((r) => setTimeout(r, 500)); await v.play(); await new Promise((r) => setTimeout(r, 3500)); v.pause();
  await new Promise((r) => setTimeout(r, 400));
  (out.delays ??= {})[rate] = s.constructor.name && +(s.aheadS()).toFixed(3);
  clearInterval(dt); (out.drift ??= {})[rate] = drifts.join(' ') + ' | ' + phases.join(' ');
  out[rate] = flashes.map((f) => { const b = beeps.find((x) => x > f - 400); return b === undefined ? null : +(b - f).toFixed(0); });
}
step('post'); await post('done', JSON.stringify(out)); step('done');
} catch (e) { await post('done', JSON.stringify({ error: String(e) })); }
"""

GAPS = r"""
const base = new URL('.', import.meta.url).href, post = (path, body) => fetch(base + path, { method: 'POST', body });
try {
const { Slowdown } = await import(base + 'bundle/slowdown.js');
const v = document.createElement('video');
Object.assign(v, { playsInline: true, src: document.querySelector('video').currentSrc });
v.style.cssText = 'position:fixed;left:0;top:0;width:80px;height:60px;z-index:99999';
document.body.append(v);
await new Promise((r) => v.readyState >= 1 ? r() : v.addEventListener('loadedmetadata', r, { once: true }));
const s = new Slowdown(v);
let starts = 0; const start = s.start.bind(s); s.start = () => { starts++; start(); };
const log = []; let phase = 'setup', lastLead = -1;
const sample = setInterval(() => {
  if (v.paused || v.seeking) { lastLead = -1; return; }
  const lead = s.lead, moving = lead && lead.currentTime !== lastLead && !lead.paused;
  lastLead = lead ? lead.currentTime : -1;
  // A held picture (start, 1/16 speed) waits for the sound by design: only moving picture counts.
  if (v.playbackRate < 0.5 * v.defaultPlaybackRate) { log.push([phase + ' (held)', 1]); return; }
  const audible = !v.muted || (moving && s.gain && s.gain.gain.value > 0.5);
  log.push([phase, audible ? 1 : 0]);
}, 50);
const play = async (name, at, ms) => { phase = name;
  if (at !== null) { v.currentTime = at; await new Promise((r) => v.addEventListener('seeked', r, { once: true })); }
  await v.play(); await new Promise((r) => setTimeout(r, ms)); v.pause(); };
await s.setRate(0.7);
await play('seek 874.9', 874.9, 7000);
await new Promise((r) => setTimeout(r, 1000));
await play('resume', null, 5000);
await play('seek 1200', 1200, 6000);
clearInterval(sample); s.dispose(); v.remove();
const out = { starts };
for (const p of [...new Set(log.map((l) => l[0]))]) {
  const xs = log.filter((l) => l[0] === p).map((l) => l[1]);
  let runs = [], run = 0; for (const x of xs) { if (!x) run++; else if (run) { runs.push(run * 50); run = 0; } } if (run) runs.push(run * 50);
  out[p] = { sampled_ms: xs.length * 50, silent_ms: xs.filter((x) => !x).length * 50, silent_stretches_ms: runs };
}
await post('done', JSON.stringify(out));
} catch (e) { await post('done', JSON.stringify({ error: String(e) })); }
"""

class H(SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
    def end_headers(self):
        self.send_header('Access-Control-Allow-Origin', '*'); super().end_headers()
    def do_GET(self):
        page = {'/': b'<!doctype html><body><script type=module src="avsync-test.js"></script>',
                '/avsync-test.js': TEST.encode(), '/gaps-test.js': GAPS.encode()}.get(self.path.split('?')[0])
        if page is None: return super().do_GET()
        self.send_response(200)
        self.send_header('Content-Type', 'text/javascript' if '.js' in self.path else 'text/html')
        self.send_header('Content-Length', str(len(page))); self.end_headers(); self.wfile.write(page)
    def do_POST(self):
        results.append(json.loads(self.rfile.read(int(self.headers['Content-Length'])))); done.set()
        self.send_response(200); self.end_headers()

srv = ThreadingHTTPServer(('127.0.0.1', PORT), partial(H, directory=str(d)))
threading.Thread(target=srv.serve_forever, daemon=True).start()
if phone:
    subprocess.run([ADB, 'reverse', f'tcp:{PORT}', f'tcp:{PORT}'], check=True, capture_output=True)
    cdp = r"""const [port, expr] = process.argv.slice(1);
const page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((p) => p.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr } }));
await new Promise((r) => ws.addEventListener('message', r, { once: true })); ws.close();"""
    run = lambda expr: subprocess.run(['node', '--input-type=module', '-e', cdp, sys.argv[3], expr], check=True)
    gaps = len(sys.argv) > 4 and sys.argv[4] == 'gaps'
    run(f"import('http://127.0.0.1:{PORT}/{'gaps' if gaps else 'avsync'}-test.js?' + Date.now())")
    ok = done.wait(120)
    run('location.reload()')
    subprocess.run([ADB, 'reverse', '--remove', f'tcp:{PORT}'], capture_output=True)
else:
    chrome = subprocess.Popen(['google-chrome', '--headless=new', '--autoplay-policy=no-user-gesture-required',
                               f'--user-data-dir={d}/chrome-profile', '--no-first-run', f'http://127.0.0.1:{PORT}/'],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    ok = done.wait(120)
    os.kill(chrome.pid, signal.SIGTERM); chrome.wait()
srv.shutdown()
if not ok: sys.exit('timed out')
if 'error' in results[0]: sys.exit('page error: ' + results[0]['error'])
if 'starts' in results[0]:
    for k, v in results[0].items(): print(k, v)
    sys.exit()
print('lead ahead of picture (aheadS), s:', results[0].pop('delays', None))
for r, d in (results[0].pop('drift', None) or {}).items(): print(f'{r}x lead minus target while running, ms: {d}')
for rate, offs in results[0].items():
    good = sorted(o for o in offs if o is not None and abs(o) < 500)
    print(f'{rate}x  sound minus picture, ms: {offs}  median {good[len(good) // 2] if good else None}')
