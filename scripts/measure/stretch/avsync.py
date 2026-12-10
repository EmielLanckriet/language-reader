"""Lip-sync check for src/lib/media/slowdown.ts: how far the sound trails the picture.

usage: avsync.py dir [phone CDP_PORT] [gaps|pauses|tone]   (dir holds flash-beep.mp4: a white flash and a 1 kHz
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
"pauses": longer pauses at line ends (#68), 0.6 s, a line at each beep, at 1x and 0.7x: the speed
changes between beeps and is back before each, so every beep checks that the picture followed.
"tone": the pitch of a steady 1 kHz tone (dir/tone.wav, 12 s) through 0.6 s line pauses at 1x, for
several delays of the pitch correction (Slowdown.shiftDelayS): blocks of ~21 ms more than 100 cents
off. The lead's speed changes around every line end; a correction out of step shows as a wrong pitch.
Without "phone" it runs in headless Chrome. With "phone" it runs inside the app's page on the
phone (adb forward to CDP_PORT already set up): the files come from this laptop through adb
reverse, the beeps are played aloud, and the page is reloaded afterwards.
"""
import sys, json, pathlib, subprocess, threading, os, signal
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from functools import partial

d = pathlib.Path(sys.argv[1]).resolve()
phone = len(sys.argv) > 3 and sys.argv[2] == 'phone'
pauses = 'pauses' in sys.argv[2:]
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
const PAUSES = 0; if (PAUSES) await s.setPauses(Array.from({ length: 12 }, (_, k) => ({ start: k, end: k + 0.11 })), PAUSES);
for (const rate of PAUSES ? [1, 0.7] : [0.9, 0.75, 0.6, 0.5]) {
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

TONE = r"""
const base = new URL('.', import.meta.url).href, post = (path, body) => fetch(base + path, { method: 'POST', body });
try {
let block = null;
const connect = AudioNode.prototype.connect;
AudioNode.prototype.connect = function (target, ...rest) {
  if (target instanceof AudioDestinationNode) {
    const ctx = target.context, tap = ctx.createScriptProcessor(1024, 2, 2);
    tap.onaudioprocess = (e) => {
      const ch = e.inputBuffer.getChannelData(0); let z = 0, en = 0;
      for (let i = 1; i < ch.length; i++) { if ((ch[i - 1] < 0) !== (ch[i] < 0)) z++; en += ch[i] * ch[i]; }
      for (let c = 0; c < 2; c++) e.outputBuffer.getChannelData(c).set(e.inputBuffer.getChannelData(c));
      if (block && Math.sqrt(en / ch.length) > 0.05) block.push(z / 2 / (ch.length / ctx.sampleRate));
    };
    connect.call(this, tap); connect.call(tap, target); return target;
  }
  return connect.call(this, target, ...rest);
};
const v = document.createElement('video');
Object.assign(v, { crossOrigin: 'anonymous', playsInline: true, src: base + 'tone.wav' });
document.body.append(v);
const { Slowdown } = await import(base + 'bundle/slowdown.js');
const s = new Slowdown(v);
await new Promise((r) => v.readyState >= 2 ? r() : v.addEventListener('canplay', r, { once: true }));
await s.setPauses(Array.from({ length: 12 }, (_, k) => ({ start: k, end: k + 0.11 })), 0.6);
await s.setRate(1);
const out = {};
for (const delay of [0, 0.03, 0.05, 0.08, 0.12, 0.05]) {
  s.shiftDelayS = delay;
  v.currentTime = 0.5; await new Promise((r) => v.addEventListener('seeked', r, { once: true }));
  await v.play(); await new Promise((r) => setTimeout(r, 1500)); block = [];
  await new Promise((r) => setTimeout(r, 4000)); const got = block; block = null; v.pause();
  const cents = got.filter((f) => f > 0).map((f) => 1200 * Math.log2(f / 1000));
  (out[delay] ??= []).push(`${cents.filter((c) => Math.abs(c) > 100).length}/${cents.length}`);
  await new Promise((r) => setTimeout(r, 400));
}
s.dispose(); v.remove();
await post('done', JSON.stringify({ tone: out }));
} catch (e) { await post('done', JSON.stringify({ error: String(e) })); }
"""

class H(SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
    def end_headers(self):
        self.send_header('Access-Control-Allow-Origin', '*'); super().end_headers()
    def do_GET(self):
        page = {'/': b'<!doctype html><body><script type=module src="avsync-test.js"></script>',
                '/tone.html': b'<!doctype html><body><script type=module src="tone-test.js"></script>',
                '/avsync-test.js': TEST.replace('const PAUSES = 0;', f'const PAUSES = {0.6 if pauses else 0};').encode(), '/gaps-test.js': GAPS.encode(), '/tone-test.js': TONE.encode()}.get(self.path.split('?')[0])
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
    gaps = 'gaps' in sys.argv[2:]
    test = 'gaps' if gaps else 'tone' if 'tone' in sys.argv[2:] else 'avsync'
    run(f"import('http://127.0.0.1:{PORT}/{test}-test.js?' + Date.now())")
    ok = done.wait(120)
    run('location.reload()')
    subprocess.run([ADB, 'reverse', '--remove', f'tcp:{PORT}'], capture_output=True)
else:
    chrome = subprocess.Popen(['google-chrome', '--headless=new', '--autoplay-policy=no-user-gesture-required',
                               f'--user-data-dir={d}/chrome-profile', '--no-first-run',
                               f'http://127.0.0.1:{PORT}/' + ('tone.html' if 'tone' in sys.argv[2:] else '')],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    ok = done.wait(120)
    os.kill(chrome.pid, signal.SIGTERM); chrome.wait()
srv.shutdown()
if not ok: sys.exit('timed out')
if 'error' in results[0]: sys.exit('page error: ' + results[0]['error'])
if 'tone' in results[0]:
    for delay, runs in results[0]['tone'].items(): print(f'correction delay {delay} s: blocks >100 cents off {runs}')
    sys.exit()
if 'starts' in results[0]:
    for k, v in results[0].items(): print(k, v)
    sys.exit()
print('lead ahead of picture (aheadS), s:', results[0].pop('delays', None))
for r, d in (results[0].pop('drift', None) or {}).items(): print(f'{r}x lead minus target while running, ms: {d}')
for rate, offs in results[0].items():
    good = sorted(o for o in offs if o is not None and abs(o) < 500)
    print(f'{rate}x  sound minus picture, ms: {offs}  median {good[len(good) // 2] if good else None}')
