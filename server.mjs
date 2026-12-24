#!/usr/bin/env node
// Premiere Pro MCP server, no dependencies.
// MCP client <-stdio-> this process <-HTTP on 127.0.0.1-> "Sequence Relay" UXP panel inside Premiere.
// The panel only runs the fixed operations in plugin/main.js; there is no run-any-script tool.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.SEQUENCE_RELAY_TEST_PORT || 47613); // keep in sync with setup.mjs; the override is for test.mjs only
const IDLE_MS = 5 * 60_000; // free the port after this long without Premiere commands, so other chats can use it
const HOLD_MS = 10_000; // how long a panel poll waits for a command
const CONNECT_WAIT_MS = Number(process.env.SEQUENCE_RELAY_CONNECT_WAIT_MS || 8000);
const LAUNCH_WAIT_MS = 4 * 60_000; // Premiere's cold start plus the panel's first poll
const AUTO_LAUNCH = process.env.SEQUENCE_RELAY_NO_LAUNCH !== '1';
// Close Premiere after IDLE_MS without commands, but only if this server started it.
const AUTO_QUIT = process.env.SEQUENCE_RELAY_NO_AUTO_QUIT !== '1';
const readSecret = (f) => { try { return fs.readFileSync(path.join(HERE, f), 'utf8').trim(); } catch { return ''; } };
const TOKEN = process.env.SEQUENCE_RELAY_TEST_TOKEN || readSecret('.bridge-token');
// The panel only obeys a reply carrying this second secret, so another program squatting the port can't drive it.
const SERVER_TOKEN = process.env.SEQUENCE_RELAY_TEST_TOKEN ? 'test' : readSecret('.bridge-server-token');
const log = (...a) => process.stderr.write(`[sequence-relay] ${a.join(' ')}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- bridge to the panel
const bridge = { server: null, starting: null, waiter: null, queue: [], pending: new Map(), inflight: null, lastSeen: 0, idle: null };
// The panel runs one step at a time and does not poll meanwhile, so a step that was sent means "busy", not "gone".
const busy = () => !!bridge.inflight && Date.now() < bridge.inflight.until;

function startBridge() {
  if (bridge.server) return Promise.resolve();
  if (bridge.starting) return bridge.starting;
  if (!TOKEN || !SERVER_TOKEN) return Promise.reject(new Error('No bridge token yet. Run: node setup.mjs'));
  bridge.starting = new Promise((resolve, reject) => {
    const srv = http.createServer(onRequest);
    srv.once('error', (err) => {
      bridge.starting = null;
      reject(err.code === 'EADDRINUSE'
        ? new Error(`Port ${PORT} is busy: another chat (it frees up after 5 minutes without Premiere commands) or another program holds it. Use that chat or try again later.`)
        : err);
    });
    srv.listen(PORT, '127.0.0.1', () => {
      bridge.server = srv;
      bridge.starting = null;
      log(`bridge listening on 127.0.0.1:${PORT}`);
      resolve();
    });
  });
  return bridge.starting;
}

function stopBridge() {
  if (!bridge.server) return;
  if (bridge.waiter) bridge.waiter.writeHead(204).end();
  bridge.waiter = null;
  bridge.server.close();
  bridge.server.closeAllConnections();
  bridge.server = null;
  bridge.lastSeen = 0;
  log('bridge closed (idle)');
}

function touch() {
  clearTimeout(bridge.idle);
  bridge.idle = setTimeout(() => {
    if (bridge.pending.size || busy()) return touch();
    if (!weLaunched || !AUTO_QUIT) return stopBridge();
    weLaunched = false; // one try: if it stays open (a save prompt), leave it to the user
    quitPremiere().then((r) => log(`idle: ${r.closed ? 'closed Premiere' : r.note}`), (e) => log(`idle: left Premiere open: ${e.message}`)).finally(stopBridge);
  }, IDLE_MS);
  bridge.idle.unref();
}

function safeEqual(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function onRequest(req, res) {
  // Host check stops DNS-rebinding web pages; the custom token header stops plain cross-site requests.
  const host = req.headers.host;
  if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) return res.writeHead(421).end();
  if (!safeEqual(String(req.headers['x-bridge-token'] || ''), TOKEN)) return res.writeHead(401).end();
  bridge.lastSeen = Date.now();
  if (req.method === 'GET' && req.url === '/next') return onNext(res);
  if (req.method === 'POST' && req.url === '/result') return onResult(req, res);
  res.writeHead(404).end();
}

function sendJson(res, obj) {
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...obj, server: SERVER_TOKEN }));
}
function dispatch(res, cmd) {
  const p = bridge.pending.get(cmd.id);
  if (p) { clearTimeout(p.timer); p.timer = setTimeout(p.expire, p.timeoutMs); } // time spent queued does not count against the run
  bridge.inflight = { op: cmd.op, until: Date.now() + 2 * (p ? p.timeoutMs : 60_000) };
  sendJson(res, cmd);
}

function onNext(res) {
  bridge.inflight = null; // the panel only polls between steps
  const cmd = bridge.queue.shift();
  if (cmd) return dispatch(res, cmd);
  if (bridge.waiter) bridge.waiter.writeHead(204).end();
  bridge.waiter = res;
  const t = setTimeout(() => {
    if (bridge.waiter === res) {
      bridge.waiter = null;
      res.writeHead(204).end();
    }
  }, HOLD_MS);
  res.on('close', () => {
    clearTimeout(t);
    if (bridge.waiter === res) bridge.waiter = null;
    bridge.lastSeen = Date.now();
  });
}

function onResult(req, res) {
  const chunks = [];
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size > 16e6) req.destroy();
    else chunks.push(c);
  });
  req.on('end', () => {
    let msg;
    try {
      msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!msg || typeof msg !== 'object') throw new Error('not an object');
    } catch {
      return res.writeHead(400).end();
    }
    res.writeHead(204).end();
    const p = bridge.pending.get(msg.id);
    if (!p) return;
    bridge.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error || 'Premiere reported an error'));
  });
}

function flush() {
  if (!bridge.waiter || !bridge.queue.length) return;
  const res = bridge.waiter;
  bridge.waiter = null;
  dispatch(res, bridge.queue.shift());
}

// ---------- start Premiere when a chat needs it
const MAC = process.platform === 'darwin';
function premiereRunning() {
  try {
    if (MAC) return execFileSync('pgrep', ['-i', '^Adobe Premiere Pro'], { encoding: 'utf8', timeout: 10_000 }).trim() !== '';
    return execFileSync('tasklist', ['/FI', 'IMAGENAME eq Adobe Premiere Pro.exe', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 }).includes('Adobe Premiere Pro.exe');
  } catch {
    return false; // pgrep exits 1 when nothing matches
  }
}
// Newest "Adobe Premiere Pro <year>" install: the .exe on Windows, the .app on macOS.
function premiereExe() {
  if (process.env.PREMIERE_EXE) return process.env.PREMIERE_EXE;
  const root = MAC ? '/Applications' : 'C:\\Program Files\\Adobe';
  const dirs = fs.existsSync(root) ? fs.readdirSync(root).filter((d) => /^Adobe Premiere Pro \d{4}$/.test(d)).sort().reverse() : [];
  const hit = dirs.map((d) => path.join(root, d, MAC ? `${d}.app` : 'Adobe Premiere Pro.exe')).find((f) => fs.existsSync(f));
  if (!hit) throw new Error(`Premiere Pro is not installed in ${root} (set PREMIERE_EXE to its path)`);
  return hit;
}
// Where Premiere keeps its presets and templates: beside the .exe on Windows, inside the .app on macOS.
const appFiles = () => (MAC ? path.join(premiereExe(), 'Contents') : path.dirname(premiereExe()));
// UXP exports need a preset file. These ship with Premiere (MediaIO\systempresets).
const DEFAULT_PRESETS = {
  '.mp4': ['4E49434B_48323634', '01 - Match Source - High bitrate.epr'], // H.264
  '.mov': ['3F3F3F3F_4D6F6F56', 'H264 Match Source - High bitrate.epr'], // QuickTime H.264
  '.mp3': ['3F3F3F3F_4D503320', 'MP3 192kbps High Quality.epr'],
  '.wav': ['3F3F3F3F_57415645', 'Waveform Audio 48kHz 16-bit.epr'],
};
function defaultPreset(out) {
  const ext = path.extname(out).toLowerCase();
  const d = DEFAULT_PRESETS[ext];
  if (!d) throw new Error(`Give preset_path for ${ext} files: an .epr from Premiere's MediaIO\\systempresets folder`);
  const f = path.join(appFiles(), 'MediaIO', 'systempresets', ...d);
  if (!fs.existsSync(f)) throw new Error(`Premiere's default ${ext} preset is missing (${f}); give preset_path`);
  return f;
}
// Over SSH on Windows this process has no desktop, so Premiere would start unseen and could not be closed normally.
// A one-off scheduled task, deleted as soon as it has started, runs the program in the user's signed-in desktop instead.
const OVER_SSH = process.platform === 'win32' && !!process.env.SSH_CONNECTION;
const DESKTOP_PS = `$ErrorActionPreference = 'Stop'
$n = 'sequence-relay-' + [guid]::NewGuid()
$a = @{ Execute = $env:DESKTOP_EXE }
if ($env:DESKTOP_ARGS) { $a.Argument = $env:DESKTOP_ARGS }
$p = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
$s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -Priority 4 -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $n -Action (New-ScheduledTaskAction @a) -Principal $p -Settings $s | Out-Null
try {
  Start-ScheduledTask -TaskName $n
  $end = (Get-Date).AddSeconds(15)
  while ((Get-ScheduledTaskInfo -TaskName $n).LastTaskResult -eq 267011) {
    if ((Get-Date) -gt $end) { exit 3 }
    Start-Sleep -Milliseconds 300
  }
} finally { Unregister-ScheduledTask -TaskName $n -Confirm:$false }`;
function onDesktop(exe, args = '') {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(DESKTOP_PS, 'utf16le').toString('base64')],
    { stdio: 'ignore', windowsHide: true, env: { ...process.env, DESKTOP_EXE: exe, DESKTOP_ARGS: args } });
  child.done = new Promise((resolve) => child.on('exit', (code) => {
    if (code) child.emit('error', new Error(code === 3 ? 'nobody is signed in to the desktop of this PC' : `the desktop start task failed (code ${code})`));
    resolve();
  }));
  return child;
}
let launchedAt = 0, weLaunched = false;
function launchPremiere() {
  const exe = premiereExe();
  log(`starting ${exe}`);
  launchedAt = Date.now();
  weLaunched = true;
  const child = OVER_SSH ? onDesktop(exe) : MAC ? spawn('open', ['-a', exe], { detached: true, stdio: 'ignore' })
    : spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: false });
  // A bad path or a refused start arrives as an 'error' event; unhandled, it would kill this server.
  child.on('error', (e) => { launchedAt = 0; child.failed = e.message; log(`could not start Premiere: ${e.message}`); });
  child.unref();
  return child;
}

// Close Premiere the normal way (as File > Exit would). Its UXP API can't tell whether a project has
// unsaved changes, so this never forces: with unsaved work Premiere asks to save and stays open.
async function quitPremiere() {
  if (!premiereRunning()) return { closed: false, note: 'Premiere is not running' };
  stopBridge();
  try {
    if (MAC) execFileSync('osascript', ['-e', `tell application ${JSON.stringify(path.basename(premiereExe(), '.app'))} to quit`], { timeout: 30_000 });
    else if (OVER_SSH) {
      const child = onDesktop('C:\\Windows\\System32\\taskkill.exe', '/IM "Adobe Premiere Pro.exe"');
      let failed;
      child.on('error', (e) => { failed = e; });
      await child.done;
      if (failed) throw failed;
    } else execFileSync('taskkill', ['/IM', 'Adobe Premiere Pro.exe'], { windowsHide: true, timeout: 30_000 }); // no /F: a normal close
  } catch (e) {
    if (premiereRunning()) throw new Error(`Could not ask Premiere to close: ${e.message}`);
  }
  for (const end = Date.now() + 60_000; Date.now() < end; await sleep(1000)) if (!premiereRunning()) return { closed: true };
  return { closed: false, note: 'Premiere is still open: it is probably asking whether to save changes. Answer that in Premiere, or save_project first and try again.' };
}

const connected = () => !!bridge.waiter || busy() || Date.now() - bridge.lastSeen < HOLD_MS + 5000;

async function callPremiere(op, args = {}, timeoutMs = 60_000) {
  await startBridge();
  touch();
  if (busy() && !premiereRunning()) bridge.inflight = null; // Premiere quit mid-step
  let wait = CONNECT_WAIT_MS, child = null;
  if (!connected() && AUTO_LAUNCH) {
    if (Date.now() - launchedAt > LAUNCH_WAIT_MS && !premiereRunning()) child = launchPremiere();
    wait = Math.max(wait, launchedAt + LAUNCH_WAIT_MS - Date.now()); // a start we began is still loading: give it the rest of its time
  }
  const deadline = Date.now() + wait;
  while (!connected() && Date.now() < deadline && !(child && child.failed)) await sleep(250);
  if (!connected()) {
    throw new Error(child && child.failed ? `Could not start Premiere (${child.failed}); check PREMIERE_EXE.`
      : premiereRunning() ? 'Premiere is running but the Sequence Relay panel did not connect. In Premiere open Window > UXP Plugins > Sequence Relay and check what it says.'
      : 'Premiere Pro is not running and did not start. Start it, then try again.');
  }
  const id = crypto.randomUUID();
  try {
    return await new Promise((resolve, reject) => {
      const expire = () => {
        const queued = bridge.queue.some((c) => c.id === id);
        bridge.pending.delete(id);
        bridge.queue = bridge.queue.filter((c) => c.id !== id);
        reject(new Error(queued
          ? `Premiere is still busy with ${bridge.inflight ? bridge.inflight.op : 'another step'}; this step was not started. Try again when it finishes.`
          : `Premiere did not answer within ${Math.round(timeoutMs / 1000)} s; the step may still finish in Premiere.`));
      };
      bridge.pending.set(id, { resolve, reject, expire, timeoutMs, timer: setTimeout(expire, timeoutMs) });
      bridge.queue.push({ id, op, args });
      flush();
    });
  } finally {
    touch();
  }
}

// ---------- input checks (done here, before anything reaches Premiere)
function num(v, name, { min = 0, max = 1e7 } = {}) {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN; // no true -> 1, [3] -> 3
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} must be a number from ${min} to ${max}`);
  return n;
}
const optNum = (v, name, o) => (v === undefined || v === null ? undefined : num(v, name, o));
function str(v, name, max = 500) {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw new Error(`${name} must be text (1-${max} characters)`);
  return v;
}
const optStr = (v, name, max) => (v === undefined || v === null || v === '' ? undefined : str(v, name, max));
function list(v, name, max) {
  if (!Array.isArray(v) || !v.length || v.length > max) throw new Error(`${name} must be a list of 1-${max} items`);
  return v;
}
function localPath(p, name) {
  str(p, name, 1000);
  if (/^[\\/]{2}/.test(p)) throw new Error(`${name}: network paths (\\\\server\\... or //server/...) are not allowed`);
  if (MAC) {
    if (!p.startsWith('/')) throw new Error(`${name} must be a full path like /Users/you/Movies/file.mp4`);
    if (/[\u0000-\u001f]/.test(p)) throw new Error(`${name} contains control characters`);
    return path.posix.normalize(p);
  }
  if (!/^[A-Za-z]:[\\/]/.test(p)) throw new Error(`${name} must be a full path like C:\\folder\\file`);
  // After "C:" a colon is an NTFS stream (taken.mp4:x writes inside an existing file); the rest are never valid in names.
  if (/[:*?"<>|\x00-\x1f]/.test(p.slice(2))) throw new Error(`${name} contains a character Windows does not allow in file names (: * ? " < > |)`);
  return path.win32.normalize(p);
}
function existingFile(p, name, exts) {
  p = localPath(p, name);
  if (exts && !exts.includes(path.extname(p).toLowerCase())) throw new Error(`${name} must end in ${exts.join(', ')}`);
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) throw new Error(`${name}: file not found: ${p}`);
  return p;
}
const writing = new Set(); // output paths a call in this session may still write
function newFile(p, name, exts) {
  p = localPath(p, name);
  if (!exts.includes(path.extname(p).toLowerCase())) throw new Error(`${name} must end in ${exts.join(', ')}`);
  if (!fs.existsSync(path.dirname(p))) throw new Error(`${name}: folder does not exist: ${path.dirname(p)}`);
  if (fs.existsSync(p) || writing.has(p.toLowerCase())) throw new Error(`${name} already exists or another call is writing it; pick a new file name (this tool never overwrites)`);
  return p;
}
// Hold the name while the call runs, and keep holding it if Premiere may still write it later (timeout, or success with no file yet).
async function writeOnce(out, fn) {
  const key = out.toLowerCase();
  writing.add(key);
  let keep = false;
  try { const r = await fn(); keep = !fs.existsSync(out); return r; }
  catch (e) { keep = /did not answer/.test(e.message) && !fs.existsSync(out); throw e; }
  finally { if (!keep) writing.delete(key); }
}
const trackRef = (v, name, kind) => {
  if (v === undefined) return undefined;
  if (!new RegExp(`^${kind}\\d{1,2}$`, 'i').test(String(v))) throw new Error(`${name} must be a track like ${kind === '[VA]' ? 'V1 or A2' : `${kind}1`}`);
  return String(v).toUpperCase();
};
const clipRef = (v, name) => {
  if (!/^[VA]\d{1,2}:\d{1,4}$/i.test(String(v))) throw new Error(`${name} must be a clip ref from get_timeline, like V1:2`);
  return String(v).toUpperCase();
};

const effectRef = (v, name = 'effect') => {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 500) return v;
  return str(String(v ?? ''), name, 300);
};
function colorValue(c) {
  const in255 = (x) => (typeof x === 'number' || (typeof x === 'string' && x.trim() !== '')) && Number(x) >= 0 && Number(x) <= 255;
  const ok = c && typeof c === 'object' && ['red', 'green', 'blue'].every((k) => in255(c[k])) && (c.alpha === undefined || in255(c.alpha));
  if (!ok) throw new Error('colour must be {red, green, blue} with values 0-255');
  return { red: Number(c.red), green: Number(c.green), blue: Number(c.blue), alpha: c.alpha === undefined ? 255 : Number(c.alpha) };
}
function paramValue(v) {
  if (typeof v === 'number') { if (!Number.isFinite(v)) throw new Error('value must be a finite number'); return v; }
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') { if (v.length > 2000) throw new Error('value text is too long'); return v; }
  if (Array.isArray(v) && v.length === 2 && v.every((x) => Number.isFinite(Number(x)))) return v.map(Number);
  if (v && typeof v === 'object') return colorValue(v);
  throw new Error('value must be a number, true/false, text, [x, y] or {red, green, blue}');
}
const MEDIA_EXTS = ['.mp4', '.mov', '.mxf', '.avi', '.mkv', '.m4v', '.mts', '.m2ts', '.webm', '.wav', '.mp3', '.aac', '.m4a', '.aif', '.aiff', '.flac', '.png', '.jpg', '.jpeg', '.tif', '.tiff', '.psd', '.gif', '.heic'];
function mediaIn(folder, recursive) {
  folder = localPath(folder, 'folder');
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new Error(`folder not found: ${folder}`);
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (out.length > 300) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory() && recursive) walk(full);
      else if (e.isFile() && MEDIA_EXTS.includes(path.extname(e.name).toLowerCase())) out.push(full);
    }
  };
  walk(folder);
  if (!out.length) throw new Error(`No media files in ${folder}`);
  if (out.length > 300) throw new Error('More than 300 media files; import a smaller folder');
  return out;
}
const builtInMogrt = (name) => existingFile(path.join(appFiles(), 'Essential Graphics', name), 'template', ['.mogrt']);

// ---------- tools
const VIDEO_EXTS = ['.mp4', '.mov', '.mxf', '.avi', '.gif', '.wav', '.mp3', '.aac', '.m4a', '.aif', '.aiff'];
const IMAGE_EXTS = ['.png', '.jpg', '.jpeg'];
const S = (description) => ({ type: 'string', description });
const N = (description) => ({ type: 'number', description });
const SEQ = { sequence: S('Sequence name. Leave out to use the active sequence.') };
const RO = { readOnlyHint: true };

const TOOLS = [
  {
    name: 'quit_premiere',
    description: 'Close Premiere Pro when you are done with it (a normal close; it never discards work). If a project has unsaved changes Premiere asks to save and stays open, so save_project first. Premiere also closes by itself 5 minutes after the last command if a chat started it.',
    properties: {},
    run: () => quitPremiere(),
  },
  {
    name: 'premiere_status',
    description: 'Check the link to Premiere Pro and show the open project and active sequence. Starts Premiere if it is not running (can take a minute or two).',
    properties: {},
    annotations: RO,
    run: () => callPremiere('status', {}, 15_000),
  },
  {
    name: 'list_sequences',
    description: 'List the sequences in the open project.',
    properties: {},
    annotations: RO,
    run: () => callPremiere('list_sequences'),
  },
  {
    name: 'list_project_items',
    description: 'List bins and media in the Project panel. Item paths look like "Footage/Day 1/clip.mp4"; other tools take these paths.',
    properties: { bin: S('Bin path to start from. Leave out for the top level.'), depth: N('How many bin levels to open, 1-6 (default 3).') },
    annotations: RO,
    run: (a) => callPremiere('list_project_items', { bin: optStr(a.bin, 'bin', 1000), depth: Math.round(optNum(a.depth, 'depth', { min: 1, max: 6 }) ?? 3) }),
  },
  {
    name: 'get_timeline',
    description: 'Show a sequence: duration, playhead, in/out, tracks and every clip with times in seconds. Each clip has a ref like "V1:2" (track V1, 2nd clip) used by the edit tools. Refs can shift after an edit, so read the timeline again before the next edit.',
    properties: { track: S('Only this track, like V2 or A1. Leave out for all tracks.'), ...SEQ },
    annotations: RO,
    run: (a) => callPremiere('get_timeline', { track: optStr(a.track, 'track'), sequence: optStr(a.sequence, 'sequence') }),
  },
  {
    name: 'list_markers',
    description: 'List the markers on a sequence.',
    properties: SEQ,
    annotations: RO,
    run: (a) => callPremiere('list_markers', { sequence: optStr(a.sequence, 'sequence') }),
  },
  {
    name: 'import_files',
    description: 'Import media files (video, audio, images) into the project.',
    properties: { paths: { type: 'array', items: { type: 'string' }, description: 'Full paths of the files, like C:\\Footage\\a.mp4 (on macOS: /Users/you/Movies/a.mp4)' }, bin: S('Bin path to import into. Leave out for the top level.') },
    required: ['paths'],
    run: (a) => callPremiere('import_files', { paths: list(a.paths, 'paths', 200).map((p) => existingFile(p, 'path')), bin: optStr(a.bin, 'bin', 1000) }, 10 * 60_000),
  },
  {
    name: 'create_bin',
    description: 'Create a bin in the Project panel.',
    properties: { name: S('Bin name'), parent: S('Parent bin path. Leave out for the top level.') },
    required: ['name'],
    run: (a) => callPremiere('create_bin', { name: str(a.name, 'name', 200), parent: optStr(a.parent, 'parent', 1000) }),
  },
  {
    name: 'create_sequence',
    description: 'Create a sequence. If you give clips, its settings match the first clip and the clips are placed one after another.',
    properties: { name: S('Sequence name'), clips: { type: 'array', items: { type: 'string' }, description: 'Project item paths to place, in order' }, bin: S('Bin to put the sequence in') },
    required: ['name'],
    run: (a) => callPremiere('create_sequence', {
      name: str(a.name, 'name', 200),
      clips: a.clips === undefined ? undefined : list(a.clips, 'clips', 500).map((c) => str(c, 'clip', 1000)),
      bin: optStr(a.bin, 'bin', 1000),
    }, 5 * 60_000),
  },
  {
    name: 'open_sequence',
    description: 'Open a sequence in the timeline and make it the active one.',
    properties: { sequence: S('Sequence name') },
    required: ['sequence'],
    run: (a) => callPremiere('open_sequence', { sequence: str(a.sequence, 'sequence') }),
  },
  {
    name: 'add_clip',
    description: 'Put a project item on the timeline at a time (seconds). Overwrite replaces what is there; insert pushes later clips right.',
    properties: {
      item: S('Project item path, like "Footage/clip.mp4"'),
      at: N('Timeline time in seconds'),
      video_track: S('Video track, default V1'),
      audio_track: S('Audio track, default A1'),
      mode: { type: 'string', enum: ['overwrite', 'insert'], description: 'Default overwrite' },
      ...SEQ,
    },
    required: ['item', 'at'],
    run: (a) => callPremiere('add_clip', {
      item: str(a.item, 'item', 1000),
      at: num(a.at, 'at'),
      video_track: trackRef(a.video_track, 'video_track', 'V'),
      audio_track: trackRef(a.audio_track, 'audio_track', 'A'),
      mode: a.mode === 'insert' ? 'insert' : 'overwrite',
      sequence: optStr(a.sequence, 'sequence'),
    }),
  },
  {
    name: 'edit_clip',
    description: 'Change one timeline clip: move it, trim it, change which part of the source it plays, rename it, or turn it off/on. All times in seconds. Linked audio is not changed with it; edit the A clip too. Each timing change is its own undo step.',
    properties: {
      clip: S('Clip ref from get_timeline, like V1:2'),
      move_to: N('New start time on the timeline (keeps its length)'),
      start: N('Trim: new start time on the timeline, keeping the end'),
      end: N('Trim: new end time on the timeline'),
      source_in: N('New in point inside the source media'),
      source_out: N('New out point inside the source media'),
      enabled: { type: 'boolean', description: 'false turns the clip off without removing it' },
      name: S('New clip name'),
      ...SEQ,
    },
    required: ['clip'],
    run: (a) => callPremiere('edit_clip', {
      clip: clipRef(a.clip, 'clip'),
      move_to: optNum(a.move_to, 'move_to'),
      start: optNum(a.start, 'start'),
      end: optNum(a.end, 'end'),
      source_in: optNum(a.source_in, 'source_in'),
      source_out: optNum(a.source_out, 'source_out'),
      enabled: typeof a.enabled === 'boolean' ? a.enabled : undefined,
      name: optStr(a.name, 'name', 200),
      sequence: optStr(a.sequence, 'sequence'),
    }),
  },
  {
    name: 'remove_clips',
    description: 'Remove clips from the timeline. ripple: true also closes the gaps. Undo in Premiere brings them back.',
    properties: { clips: { type: 'array', items: { type: 'string' }, description: 'Clip refs like ["V1:2","A1:2"]' }, ripple: { type: 'boolean', description: 'Close the gaps (default false)' }, ...SEQ },
    required: ['clips'],
    annotations: { destructiveHint: true },
    run: (a) => callPremiere('remove_clips', { clips: list(a.clips, 'clips', 200).map((c) => clipRef(c, 'clip')), ripple: a.ripple === true, sequence: optStr(a.sequence, 'sequence') }),
  },
  {
    name: 'razor',
    description: 'Cut clips at a time (seconds), on one track or on all tracks. On Premiere 26.3 each cut takes several undo steps (trims, a copy and a slip).',
    properties: { at: N('Time in seconds'), track: S('Track like V1 or A2. Leave out to cut every track.'), ...SEQ },
    required: ['at'],
    run: (a) => callPremiere('razor', { at: num(a.at, 'at'), track: a.track === undefined ? undefined : (trackRef(a.track, 'track', '[VA]')), sequence: optStr(a.sequence, 'sequence') }),
  },
  {
    name: 'add_marker',
    description: 'Add a marker to a sequence.',
    properties: { at: N('Time in seconds'), name: S('Marker name'), comment: S('Marker comment'), duration: N('Length in seconds, default 0'), ...SEQ },
    required: ['at'],
    run: (a) => callPremiere('add_marker', {
      at: num(a.at, 'at'),
      name: optStr(a.name, 'name', 200) ?? '',
      comment: optStr(a.comment, 'comment', 2000) ?? '',
      duration: optNum(a.duration, 'duration') ?? 0,
      sequence: optStr(a.sequence, 'sequence'),
    }),
  },
  {
    name: 'set_playhead',
    description: 'Move the playhead to a time (seconds).',
    properties: { at: N('Time in seconds'), ...SEQ },
    required: ['at'],
    run: (a) => callPremiere('set_playhead', { at: num(a.at, 'at'), sequence: optStr(a.sequence, 'sequence') }),
  },
  {
    name: 'set_in_out',
    description: 'Set the sequence In and Out points, for example to export only that part with export_sequence range "in_out".',
    properties: { in: N('In point, seconds'), out: N('Out point, seconds'), ...SEQ },
    required: ['in', 'out'],
    run: (a) => callPremiere('set_in_out', { in: num(a.in, 'in'), out: num(a.out, 'out'), sequence: optStr(a.sequence, 'sequence') }),
  },
  {
    name: 'duplicate_sequence',
    description: 'Copy a sequence. Do this before a big edit so the original stays untouched.',
    properties: SEQ,
    run: (a) => callPremiere('duplicate_sequence', { sequence: optStr(a.sequence, 'sequence') }),
  },
  {
    name: 'save_project',
    description: 'Save the open project.',
    properties: {},
    run: () => callPremiere('save_project', {}, 5 * 60_000),
  },
  {
    name: 'open_project',
    description: 'Open a Premiere project (.prproj). Premiere starts by itself if needed.',
    properties: { path: S('Full path of the .prproj file') },
    required: ['path'],
    run: (a) => callPremiere('open_project', { path: existingFile(a.path, 'path', ['.prproj']) }, 5 * 60_000),
  },
  {
    name: 'create_project',
    description: 'Create a new, empty Premiere project and open it.',
    properties: { path: S('Full path for the new .prproj file, like C:\\Videos\\Trip\\trip.prproj') },
    required: ['path'],
    run: (a) => { const out = newFile(a.path, 'path', ['.prproj']); return writeOnce(out, () => callPremiere('create_project', { path: out }, 2 * 60_000)); },
  },
  {
    name: 'export_sequence',
    description: `Render a sequence to a new file (${VIDEO_EXTS.join(' ')}). Premiere is busy until it finishes. Never overwrites an existing file.`,
    properties: {
      output_path: S('Full path of the new file, like C:\\Exports\\cut-v1.mp4'),
      preset_path: S('Full path to an export preset (.epr). Leave out for H.264 Match Source (.mp4/.mov), MP3 192 kbps or 48 kHz WAV.'),
      range: { type: 'string', enum: ['full', 'in_out'], description: 'Whole sequence (default) or only between In and Out' },
      ...SEQ,
    },
    required: ['output_path'],
    run: async (a) => {
      const out = newFile(a.output_path, 'output_path', VIDEO_EXTS);
      const preset = a.preset_path ? existingFile(a.preset_path, 'preset_path', ['.epr']) : defaultPreset(out);
      return writeOnce(out, async () => {
        const res = await callPremiere('export_sequence', { output_path: out, preset_path: preset, range: a.range === 'in_out' ? 'in_out' : 'full', sequence: optStr(a.sequence, 'sequence') }, 3 * 60 * 60_000);
        const size = () => fs.statSync(out, { throwIfNoEntry: false })?.size ?? null;
        const s1 = size(); await sleep(2000); const s2 = size(); // still growing means Premiere is still writing
        return { ...res, file_size_mb: s2 === null ? null : Math.round(s2 / 1e4) / 100,
          note: s2 === null ? 'Premiere accepted the export but the file is not there yet; it may still be rendering.' : s1 !== s2 ? 'The file is still growing; Premiere is still writing it.' : undefined };
      });
    },
  },
  {
    name: 'export_frame',
    description: 'Save a still image of the sequence at a time and show it to you, to check how the edit looks.',
    properties: {
      at: N('Time in seconds'),
      output_path: S('Full path of the new image (.png or .jpg)'),
      width: N('Width in pixels. Leave out for the sequence size.'),
      height: N('Height in pixels. Leave out for the sequence size.'),
      ...SEQ,
    },
    required: ['at', 'output_path'],
    run: async (a) => {
      const out = newFile(a.output_path, 'output_path', IMAGE_EXTS);
      return writeOnce(out, () => exportFrame(a, out));
    },
  },
  // ----- discovery
  {
    name: 'premiere_capabilities',
    description: 'Show which optional Premiere features this Premiere version offers (speed changes, scene detection, speech-to-text, transitions, effects, XML/OTIO/AAF export, mattes).',
    properties: {},
    annotations: RO,
    run: () => callPremiere('capabilities'),
  },
  {
    name: 'list_effects',
    description: 'List the effect or transition names Premiere has, optionally filtered by a word. Use the exact names with apply_effect / add_transition.',
    properties: { kind: { type: 'string', enum: ['video', 'audio', 'transition'], description: 'Default video' }, filter: S('Only names containing this text, like "blur" or "dissolve"') },
    annotations: RO,
    run: (a) => callPremiere('list_effects', { kind: ['audio', 'transition'].includes(a.kind) ? a.kind : 'video', filter: optStr(a.filter, 'filter', 100) }),
  },
  {
    name: 'get_clip_effects',
    description: 'Show every effect on a timeline clip (including built-in Motion, Opacity, Volume) with each parameter\'s value, whether it is animated, and keyframe times (timeline seconds).',
    properties: { clip: S('Clip ref like V1:2'), at: N('Read values at this timeline time (default: clip start)'), ...SEQ },
    required: ['clip'],
    annotations: RO,
    run: (a) => callPremiere('get_clip_effects', { clip: clipRef(a.clip, 'clip'), at: optNum(a.at, 'at'), sequence: optStr(a.sequence, 'sequence') }),
  },
  {
    name: 'get_selection',
    description: 'Show which timeline clips are selected in Premiere right now, as clip refs.',
    properties: SEQ,
    annotations: RO,
    run: (a) => callPremiere('get_selection', { sequence: optStr(a.sequence, 'sequence') }),
  },
  {
    name: 'item_info',
    description: 'Details of a project item: media file path, offline or not, proxy, transcript, frame size, label, metadata.',
    properties: { item: S('Project item path') },
    required: ['item'],
    annotations: RO,
    run: (a) => callPremiere('item_info', { item: str(a.item, 'item', 1000) }),
  },
  {
    name: 'get_sequence_settings',
    description: 'Show a sequence\'s frame size, frame rate, pixel aspect, audio sample rate and editing mode.',
    properties: SEQ,
    annotations: RO,
    run: (a) => callPremiere('get_sequence_settings', { sequence: optStr(a.sequence, 'sequence') }),
  },
  // ----- effects and animation
  {
    name: 'apply_effect',
    description: 'Add an effect to one or more timeline clips (one undo step). Video effects go on V clips, audio effects on A clips. Get names from list_effects.',
    properties: { clips: { type: 'array', items: { type: 'string' }, description: 'Clip refs like ["V1:1","V1:2"]' }, effect: S('Effect name, like "Gaussian Blur" or "Lumetri Color"'), ...SEQ },
    required: ['clips', 'effect'],
    run: (a) => callPremiere('apply_effect', { clips: list(a.clips, 'clips', 200).map((c) => clipRef(c, 'clip')), effect: str(a.effect, 'effect', 300), sequence: optStr(a.sequence, 'sequence') }),
  },
  {
    name: 'remove_effect',
    description: 'Remove an effect from a timeline clip. effect is its number or name from get_clip_effects.',
    properties: { clip: S('Clip ref like V1:2'), effect: { type: ['string', 'number'], description: 'Effect number or name' }, ...SEQ },
    required: ['clip', 'effect'],
    annotations: { destructiveHint: true },
    run: (a) => callPremiere('remove_effect', { clip: clipRef(a.clip, 'clip'), effect: effectRef(a.effect), sequence: optStr(a.sequence, 'sequence') }),
  },
  {
    name: 'set_effect_param',
    description: 'Set an effect parameter on a clip: Motion Scale/Position/Rotation, Opacity, Volume Level, Lumetri sliders, Crop edges, a template\'s text, and so on. Give at (timeline seconds) to add a keyframe there instead, which is how you animate (e.g. zoom: Scale 100 at clip start, 120 at 3 s). Values: numbers, true/false, text, [x, y] for points as fractions of the frame (0-1, centre is [0.5, 0.5]), {red, green, blue} for colours. Check names and current values with get_clip_effects first.',
    properties: {
      clip: S('Clip ref like V1:2'),
      effect: { type: ['string', 'number'], description: 'Effect number or name, like "Motion"' },
      param: { type: ['string', 'number'], description: 'Parameter number or name, like "Scale"' },
      value: { description: 'New value' },
      at: N('Timeline time in seconds for a keyframe. Leave out to set one value for the whole clip.'),
      animated: { type: 'boolean', description: 'Pass false to remove existing animation and set a single value' },
      ...SEQ,
    },
    required: ['clip', 'effect', 'param', 'value'],
    run: (a) => callPremiere('set_effect_param', {
      clip: clipRef(a.clip, 'clip'),
      effect: effectRef(a.effect),
      param: effectRef(a.param, 'param'),
      value: paramValue(a.value),
      at: optNum(a.at, 'at'),
      animated: typeof a.animated === 'boolean' ? a.animated : undefined,
      sequence: optStr(a.sequence, 'sequence'),
    }),
  },
  {
    name: 'remove_keyframes',
    description: 'Remove the keyframe at a time, or every keyframe between at and to (timeline seconds), from one effect parameter.',
    properties: { clip: S('Clip ref like V1:2'), effect: { type: ['string', 'number'] }, param: { type: ['string', 'number'] }, at: N('Time in seconds'), to: N('End of range in seconds'), ...SEQ },
    required: ['clip', 'effect', 'param', 'at'],
    annotations: { destructiveHint: true },
    run: (a) => callPremiere('remove_keyframes', { clip: clipRef(a.clip, 'clip'), effect: effectRef(a.effect), param: effectRef(a.param, 'param'), at: num(a.at, 'at'), to: optNum(a.to, 'to'), sequence: optStr(a.sequence, 'sequence') }),
  },
  {
    name: 'add_transition',
    description: 'Add a video transition (default Cross Dissolve) at the start, end or both edges of one or more V clips, in one undo step.',
    properties: {
      clips: { type: 'array', items: { type: 'string' }, description: 'V clip refs' },
      transition: S('Transition name or part of it, from list_effects kind "transition". Default "cross dissolve".'),
      edge: { type: 'string', enum: ['start', 'end', 'both'], description: 'Default end' },
      duration: N('Seconds, default Premiere\'s setting'),
      single_sided: { type: 'boolean', description: 'Keep the transition on this clip only' },
      ...SEQ,
    },
    required: ['clips'],
    run: (a) => callPremiere('add_transition', {
      clips: list(a.clips, 'clips', 200).map((c) => clipRef(c, 'clip')),
      transition: optStr(a.transition, 'transition', 300),
      edge: ['start', 'both'].includes(a.edge) ? a.edge : 'end',
      duration: optNum(a.duration, 'duration', { min: 0.01, max: 600 }),
      single_sided: typeof a.single_sided === 'boolean' ? a.single_sided : undefined,
      sequence: optStr(a.sequence, 'sequence'),
    }),
  },
  {
    name: 'remove_transition',
    description: 'Remove the video transition at the start or end of a V clip.',
    properties: { clip: S('V clip ref'), edge: { type: 'string', enum: ['start', 'end'] }, ...SEQ },
    required: ['clip'],
    annotations: { destructiveHint: true },
    run: (a) => callPremiere('remove_transition', { clip: clipRef(a.clip, 'clip'), edge: a.edge === 'start' ? 'start' : 'end', sequence: optStr(a.sequence, 'sequence') }),
  },
  {
    name: 'set_speed',
    description: 'Change clip speed (percent, 100 = normal) and/or play it backwards. Not every Premiere version supports this; premiere_capabilities tells you.',
    properties: {
      clips: { type: 'array', items: { type: 'string' }, description: 'Clip refs' },
      speed: N('Percent, e.g. 50 for half speed, 200 for double'),
      reverse: { type: 'boolean' },
      ripple: { type: 'boolean', description: 'Shift later clips to fit the new length' },
      keep_pitch: { type: 'boolean', description: 'Keep audio pitch' },
      ...SEQ,
    },
    required: ['clips'],
    run: (a) => callPremiere('set_speed', {
      clips: list(a.clips, 'clips', 200).map((c) => clipRef(c, 'clip')),
      speed: optNum(a.speed, 'speed', { min: 1, max: 100000 }),
      reverse: typeof a.reverse === 'boolean' ? a.reverse : undefined,
      ripple: typeof a.ripple === 'boolean' ? a.ripple : undefined,
      keep_pitch: typeof a.keep_pitch === 'boolean' ? a.keep_pitch : undefined,
      sequence: optStr(a.sequence, 'sequence'),
    }),
  },
  // ----- timeline
  {
    name: 'copy_clip',
    description: 'Copy a timeline clip to another time and/or track of the same kind; move: true moves it instead (one undo step). Copies only that track item, so copy its linked A clip separately if needed.',
    properties: {
      clip: S('Clip ref like V1:2'),
      at: N('New start time in seconds (default: same time)'),
      track: S('Target track like V2 (default: same track)'),
      move: { type: 'boolean', description: 'Remove the original' },
      insert: { type: 'boolean', description: 'Insert (push later clips) instead of overwrite' },
      ...SEQ,
    },
    required: ['clip'],
    run: (a) => callPremiere('copy_clip', {
      clip: clipRef(a.clip, 'clip'),
      at: optNum(a.at, 'at'),
      track: a.track === undefined ? undefined : trackRef(a.track, 'track', '[VA]'),
      move: a.move === true,
      insert: a.insert === true,
      sequence: optStr(a.sequence, 'sequence'),
    }),
  },
  {
    name: 'set_track',
    description: 'Mute/unmute, lock/unlock, target or rename a track.',
    properties: { track: S('Track like V1 or A2'), mute: { type: 'boolean' }, lock: { type: 'boolean' }, target: { type: 'boolean' }, name: S('New track name'), ...SEQ },
    required: ['track'],
    run: (a) => callPremiere('set_track', {
      track: trackRef(a.track, 'track', '[VA]'),
      mute: typeof a.mute === 'boolean' ? a.mute : undefined,
      lock: typeof a.lock === 'boolean' ? a.lock : undefined,
      target: typeof a.target === 'boolean' ? a.target : undefined,
      name: optStr(a.name, 'name', 200),
      sequence: optStr(a.sequence, 'sequence'),
    }),
  },
  {
    name: 'detect_scene_edits',
    description: 'Run Premiere\'s scene edit detection on clips: add markers at each detected cut (default), cut the clips there, or make subclips. Runs inside Premiere.',
    properties: { clips: { type: 'array', items: { type: 'string' } }, mode: { type: 'string', enum: ['markers', 'cuts', 'subclips'] }, ...SEQ },
    required: ['clips'],
    run: (a) => callPremiere('detect_scene_edits', { clips: list(a.clips, 'clips', 200).map((c) => clipRef(c, 'clip')), mode: ['cuts', 'subclips'].includes(a.mode) ? a.mode : 'markers', sequence: optStr(a.sequence, 'sequence') }, 30 * 60_000),
  },
  {
    name: 'edit_marker',
    description: 'Change a sequence marker: name, comment, time, duration or colour (green, red, magenta, orange, yellow, blue, cyan). marker is its number from list_markers.',
    properties: { marker: N('Marker number from list_markers'), name: S('New name'), comment: S('New comment'), at: N('New time in seconds'), duration: N('Seconds'), color: S('Colour name'), ...SEQ },
    required: ['marker'],
    run: (a) => callPremiere('edit_marker', {
      marker: Math.round(num(a.marker, 'marker', { min: 1, max: 100000 })),
      name: a.name == null ? undefined : String(a.name).slice(0, 200),
      comment: a.comment == null ? undefined : String(a.comment).slice(0, 2000),
      at: optNum(a.at, 'at'),
      duration: optNum(a.duration, 'duration'),
      color: optStr(a.color, 'color', 20),
      sequence: optStr(a.sequence, 'sequence'),
    }),
  },
  {
    name: 'remove_marker',
    description: 'Remove a sequence marker by its number from list_markers.',
    properties: { marker: N('Marker number'), ...SEQ },
    required: ['marker'],
    annotations: { destructiveHint: true },
    run: (a) => callPremiere('remove_marker', { marker: Math.round(num(a.marker, 'marker', { min: 1, max: 100000 })), sequence: optStr(a.sequence, 'sequence') }),
  },
  {
    name: 'set_work_area',
    description: 'Set the sequence work area (seconds).',
    properties: { in: N('Start'), out: N('End'), ...SEQ },
    required: ['in', 'out'],
    run: (a) => callPremiere('set_work_area', { in: num(a.in, 'in'), out: num(a.out, 'out'), sequence: optStr(a.sequence, 'sequence') }),
  },
  {
    name: 'create_subsequence',
    description: 'Make a new sequence from the part of a sequence between its In and Out points (set them with set_in_out first).',
    properties: { ignore_targeting: { type: 'boolean', description: 'Include all tracks, not only targeted ones' }, ...SEQ },
    run: (a) => callPremiere('create_subsequence', { ignore_targeting: a.ignore_targeting === true, sequence: optStr(a.sequence, 'sequence') }),
  },
  // ----- graphics
  {
    name: 'add_text',
    description: 'Put a text title or lower third on the timeline using Premiere\'s built-in Basic Title / Basic Lower Third templates. Premiere 26.3 does not let plugins change title text: the title keeps its template text and the reply says text_set: false.',
    properties: {
      text: S('The text'),
      at: N('Start time in seconds'),
      duration: N('Seconds (default: template length)'),
      style: { type: 'string', enum: ['title', 'lower_third'], description: 'Default title' },
      video_track: S('Default V2'),
      ...SEQ,
    },
    required: ['text', 'at'],
    run: (a) => callPremiere('add_mogrt', {
      path: builtInMogrt(a.style === 'lower_third' ? 'Basic Lower Third.mogrt' : 'Basic Title.mogrt'),
      text: str(a.text, 'text', 2000),
      at: num(a.at, 'at'),
      duration: optNum(a.duration, 'duration', { min: 0.04, max: 36000 }),
      video_track: trackRef(a.video_track, 'video_track', 'V'),
      sequence: optStr(a.sequence, 'sequence'),
    }),
  },
  {
    name: 'add_mogrt',
    description: 'Put a Motion Graphics Template (.mogrt file) on the timeline, optionally setting its first text field (not possible on Premiere 26.3; the reply says text_set: false).',
    properties: { path: S('Full path of the .mogrt'), at: N('Start time in seconds'), duration: N('Seconds'), text: S('Text for its first text field'), video_track: S('Default V2'), ...SEQ },
    required: ['path', 'at'],
    run: (a) => callPremiere('add_mogrt', {
      path: existingFile(a.path, 'path', ['.mogrt']),
      at: num(a.at, 'at'),
      duration: optNum(a.duration, 'duration', { min: 0.04, max: 36000 }),
      text: optStr(a.text, 'text', 2000),
      video_track: trackRef(a.video_track, 'video_track', 'V'),
      sequence: optStr(a.sequence, 'sequence'),
    }),
  },
  // ----- project items
  {
    name: 'import_folder',
    description: 'Import every media file (video, audio, image) in a folder, optionally including subfolders (max 300 files).',
    properties: { folder: S('Full folder path'), recursive: { type: 'boolean' }, bin: S('Bin path to import into') },
    required: ['folder'],
    run: (a) => callPremiere('import_files', { paths: mediaIn(a.folder, a.recursive === true), bin: optStr(a.bin, 'bin', 1000) }, 15 * 60_000),
  },
  {
    name: 'move_items',
    description: 'Move project items into a bin (leave to_bin out for the top level).',
    properties: { items: { type: 'array', items: { type: 'string' }, description: 'Project item paths' }, to_bin: S('Bin path') },
    required: ['items'],
    run: (a) => callPremiere('move_items', { items: list(a.items, 'items', 500).map((x) => str(x, 'item', 1000)), to_bin: optStr(a.to_bin, 'to_bin', 1000) }),
  },
  {
    name: 'rename_item',
    description: 'Rename a project item or bin.',
    properties: { item: S('Project item path'), name: S('New name') },
    required: ['item', 'name'],
    run: (a) => callPremiere('rename_item', { item: str(a.item, 'item', 1000), name: str(a.name, 'name', 200) }),
  },
  {
    name: 'set_label',
    description: 'Set the label colour of project items (Premiere\'s label number 0-15).',
    properties: { items: { type: 'array', items: { type: 'string' } }, label: N('0-15') },
    required: ['items', 'label'],
    run: (a) => callPremiere('set_label', { items: list(a.items, 'items', 500).map((x) => str(x, 'item', 1000)), label: Math.round(num(a.label, 'label', { min: 0, max: 15 })) }),
  },
  {
    name: 'delete_items',
    description: 'Remove items (clips, bins, sequences) from the project. Files on disk are not touched, and Edit > Undo in Premiere brings them back.',
    properties: { items: { type: 'array', items: { type: 'string' }, description: 'Project item paths' } },
    required: ['items'],
    annotations: { destructiveHint: true },
    run: (a) => callPremiere('delete_items', { items: list(a.items, 'items', 200).map((x) => str(x, 'item', 1000)) }),
  },
  {
    name: 'create_subclip',
    description: 'Make a subclip of a project clip from start to end (seconds in the source media).',
    properties: { item: S('Project clip path'), name: S('Subclip name'), start: N('Seconds'), end: N('Seconds'), video: { type: 'boolean' }, audio: { type: 'boolean' } },
    required: ['item', 'name', 'start', 'end'],
    run: (a) => {
      const start = num(a.start, 'start');
      const end = num(a.end, 'end');
      if (end <= start) throw new Error('end must be after start');
      return callPremiere('create_subclip', { item: str(a.item, 'item', 1000), name: str(a.name, 'name', 200), start, end, video: a.video !== false, audio: a.audio !== false });
    },
  },
  {
    name: 'create_matte',
    description: 'Create a colour matte (solid colour clip, {red, green, blue}) or an adjustment layer in the project.',
    properties: { kind: { type: 'string', enum: ['color', 'adjustment'] }, color: { type: 'object', description: '{red, green, blue}' }, name: S('Name for a colour matte'), width: N('Pixels'), height: N('Pixels') },
    run: (a) => callPremiere('create_matte', {
      kind: a.kind === 'adjustment' ? 'adjustment' : 'color',
      color: a.color === undefined ? undefined : colorValue(a.color),
      name: optStr(a.name, 'name', 200),
      width: optNum(a.width, 'width', { min: 16, max: 16384 }),
      height: optNum(a.height, 'height', { min: 16, max: 16384 }),
    }),
  },
  {
    name: 'relink_media',
    description: 'Point a project clip at a different media file. Not reversible with Edit > Undo; the reply gives the old path so you can relink back.',
    properties: { item: S('Project clip path'), path: S('Full path of the new media file') },
    required: ['item', 'path'],
    annotations: { destructiveHint: true },
    run: (a) => callPremiere('relink_media', { item: str(a.item, 'item', 1000), path: existingFile(a.path, 'path') }),
  },
  // ----- speech to text
  {
    name: 'transcribe',
    description: 'Start Premiere\'s own speech-to-text on a project clip (runs inside Premiere). Then read it with get_transcript, e.g. to find words to cut.',
    properties: { item: S('Project clip path'), language: S('Language code like en-US (default: Premiere\'s setting)') },
    required: ['item'],
    run: (a) => callPremiere('transcribe', { item: str(a.item, 'item', 1000), language: optStr(a.language, 'language', 20) }, 60 * 60_000),
  },
  {
    name: 'get_transcript',
    description: 'Read the transcript Premiere made for a project clip, as JSON with word timings.',
    properties: { item: S('Project clip path') },
    required: ['item'],
    annotations: RO,
    run: (a) => callPremiere('get_transcript', { item: str(a.item, 'item', 1000) }, 5 * 60_000),
  },
  // ----- interchange
  {
    name: 'export_interchange',
    description: 'Export a sequence as Final Cut Pro XML (.xml), OpenTimelineIO (.otio) or AAF (.aaf) for other editors and DaVinci Resolve. Never overwrites.',
    properties: { format: { type: 'string', enum: ['fcpxml', 'otio', 'aaf'] }, output_path: S('Full path of the new file'), ...SEQ },
    required: ['format', 'output_path'],
    run: (a) => {
      const fmt = ['otio', 'aaf'].includes(a.format) ? a.format : 'fcpxml';
      const out = newFile(a.output_path, 'output_path', [{ fcpxml: '.xml', otio: '.otio', aaf: '.aaf' }[fmt]]);
      return writeOnce(out, () => callPremiere('export_interchange', { format: fmt, output_path: out, sequence: optStr(a.sequence, 'sequence') }, 30 * 60_000));
    },
  },
];

// Premiere writes the image a moment after it reports success, so wait for it before showing it.
async function exportFrame(a, out) {
  const started = Date.now() - 1000;
  const res = await callPremiere('export_frame', {
    at: num(a.at, 'at'),
    folder: path.dirname(out),
    filename: path.basename(out),
    width: optNum(a.width, 'width', { min: 16, max: 8192 }),
    height: optNum(a.height, 'height', { min: 16, max: 8192 }),
    sequence: optStr(a.sequence, 'sequence'),
  });
  let file = findNewImage(out, started);
  for (let waited = 0; !file && waited < 15_000; waited += 250) { await sleep(250); file = findNewImage(out, started); }
  let stable = false; // never inline a half-written image
  for (let last = -1, i = 0; file && !stable && i < 20; i++) { const n = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0; stable = n > 0 && n === last; last = n; if (!stable) await sleep(150); }
  if (!file) return { ...res, note: `Premiere said it saved the frame, but no "${path.parse(out).name}.*" image appeared in ${path.dirname(out)}.` };
  if (!stable) return { ...res, saved: file, note: 'The image was still being written after 3 s, so it is not shown.' };
  const data = fs.readFileSync(file);
  const result = { ...res, saved: file };
  if (data.length > 4e6) return { ...result, note: 'Image is over 4 MB, so it is not shown inline.' };
  return { content: [{ type: 'text', text: JSON.stringify(result, null, 1) }, { type: 'image', data: data.toString('base64'), mimeType: /\.jpe?g$/i.test(file) ? 'image/jpeg' : 'image/png' }] };
}

// Premiere may add its own extension to the frame's file name, so accept any new image starting with the base name.
function findNewImage(out, since) {
  if (fs.existsSync(out)) return out;
  const { dir, name } = path.parse(out);
  return fs.readdirSync(dir)
    .filter((f) => f.startsWith(`${name}.`) && /\.(png|jpe?g)$/i.test(f))
    .map((f) => path.join(dir, f))
    .find((f) => (fs.statSync(f, { throwIfNoEntry: false })?.mtimeMs ?? 0) >= since) || null;
}

async function callTool(name, args) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
  try {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object');
    const extra = Object.keys(args).filter((k) => !Object.hasOwn(tool.properties, k));
    if (extra.length) throw new Error(`unknown argument ${extra.join(', ')}; this tool takes ${Object.keys(tool.properties).join(', ') || 'no arguments'}`);
    for (const k of tool.required || []) if (args[k] === undefined) throw new Error(`${k} is required`);
    const out = await tool.run(args);
    if (out && Array.isArray(out.content)) return out;
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 1) }] };
  } catch (e) {
    return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
  }
}

// ---------- MCP over stdio (newline-delimited JSON-RPC)
const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const listed = TOOLS.map((t) => ({
  name: t.name,
  description: t.description,
  inputSchema: { type: 'object', properties: t.properties, required: t.required || [], additionalProperties: false },
  annotations: t.annotations || {},
}));

async function handle(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // notification
  const reply = (result) => send({ jsonrpc: '2.0', id, result });
  try {
    if (method === 'initialize') {
      return reply({
        protocolVersion: params?.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'sequence-relay', version: '1.0.0' },
        instructions: 'Controls Adobe Premiere Pro through the Sequence Relay panel; Premiere starts by itself when a tool needs it. Read get_timeline before editing; clip refs like V1:2 can change after each edit. Every edit is one undo step in Premiere. Use duplicate_sequence before large changes.',
      });
    }
    if (method === 'ping') return reply({});
    if (method === 'tools/list') return reply({ tools: listed });
    if (method === 'tools/call') return reply(await callTool(params?.name, params?.arguments || {}));
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method: ${method}` } });
  } catch (e) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (line.trim()) handle(line).catch((e) => log(e.stack || e));
});
rl.on('close', () => process.exit(0));
