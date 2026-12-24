#!/usr/bin/env node
import crypto from 'node:crypto';
// Self-check without Premiere: talks to server.mjs over stdio like an MCP client does, and plays the panel over HTTP.
// Runs on its own port and token, so a live Premiere panel on 47613 can't answer it.
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOKEN = crypto.randomBytes(24).toString('hex');
const PORT = 47699;
const BASE = `http://127.0.0.1:${PORT}`;
const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

const srv = spawn(process.execPath, [path.join(HERE, 'server.mjs')], {
  env: { ...process.env, SEQUENCE_RELAY_CONNECT_WAIT_MS: '1500', SEQUENCE_RELAY_NO_LAUNCH: '1', SEQUENCE_RELAY_TEST_PORT: String(PORT), SEQUENCE_RELAY_TEST_TOKEN: TOKEN },
  stdio: ['pipe', 'pipe', 'inherit'],
});
let buf = '';
let nextId = 1;
const waiting = new Map();
srv.stdout.on('data', (d) => {
  buf += d;
  for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
    const m = JSON.parse(buf.slice(0, i));
    waiting.get(m.id)?.(m);
  }
});
const rpc = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  waiting.set(id, resolve);
  srv.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
});
const call = async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result;
const textOf = (r) => r.content[0].text;
const fails = (r, re) => assert.ok(r.isError && re.test(textOf(r)), textOf(r));

// fake panel: same protocol as plugin/main.js
let panelOn = false;
const seen = [];
async function panel(handler) {
  while (panelOn) {
    try {
      const r = await fetch(`${BASE}/next`, { headers: { 'x-bridge-token': TOKEN } });
      if (r.status !== 200) continue;
      const cmd = await r.json();
      seen.push(cmd);
      let out;
      try {
        out = { id: cmd.id, ok: true, result: await handler(cmd) };
      } catch (e) {
        out = { id: cmd.id, ok: false, error: e.message };
      }
      await fetch(`${BASE}/result`, { method: 'POST', headers: { 'x-bridge-token': TOKEN, 'content-type': 'application/json' }, body: JSON.stringify(out) });
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
const statusWithHost = (host) => new Promise((resolve) => {
  http.get({ host: '127.0.0.1', port: PORT, path: '/next', headers: { host, 'x-bridge-token': TOKEN } }, (r) => {
    r.resume();
    resolve(r.statusCode);
  });
});

let code = 0;
try {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  assert.equal(init.result.serverInfo.name, 'sequence-relay');
  const { tools } = (await rpc('tools/list')).result;
  assert.ok(tools.length >= 20, `only ${tools.length} tools`);
  assert.ok(tools.some((t) => t.name === 'quit_premiere'), 'quit_premiere listed');
  assert.ok(!tools.some((t) => /(^|_)(script|extendscript|jsx|eval|execute|run_code)(_|$)/i.test(t.name)), 'a script tool slipped in');

  // No panel yet: clear error, and the bridge is now listening.
  fails(await call('premiere_status'), /did not connect|not running/);

  // The bridge refuses requests without the token or from a foreign Host (DNS rebinding).
  assert.equal((await fetch(`${BASE}/next`)).status, 401);
  assert.equal((await fetch(`${BASE}/next`, { headers: { 'x-bridge-token': 'wrong' } })).status, 401);
  assert.equal(await statusWithHost(`evil.example:${PORT}`), 421);

  // Input checks happen before anything reaches Premiere.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ppmcp-'));
  const existing = path.join(tmp, 'taken.mp4');
  fs.writeFileSync(existing, '');
  fails(await call('export_sequence', { output_path: '\\\\server\\share\\a.mp4' }), /network/);
  fails(await call('export_sequence', { output_path: existing }), /already exists/);
  fails(await call('export_sequence', { output_path: path.join(tmp, 'a.exe') }), /must end in/);
  fails(await call('import_files', { paths: [path.join(tmp, 'missing.mp4')] }), /not found/);
  fails(await call('edit_clip', { clip: 'X9' }), /clip ref/);
  fails(await call('add_clip', { item: 'a', at: -1 }), /number/);
  fails(await call('add_clip', { item: 'a', at: 1, video_track: 'A1' }), /track like V1/);
  fails(await call('set_in_out', {}), /in is required/);
  fails(await call('no_such_tool'), /Unknown tool/);
  fails(await call('open_project', { path: existing }), /must end in \.prproj/);
  fails(await call('set_effect_param', { clip: 'V1:1', effect: 'Motion', param: 'Scale', value: { red: 300, green: 0, blue: 0 } }), /0-255/);
  fails(await call('set_effect_param', { clip: 'V1:1', effect: 'Motion', param: 'Scale', value: null }), /value is required|value must be/);
  fs.mkdirSync(path.join(tmp, 'empty'));
  fails(await call('import_folder', { folder: path.join(tmp, 'empty') }), /No media files/);
  fails(await call('add_mogrt', { path: existing, at: 0 }), /must end in \.mogrt/);
  fails(await call('export_interchange', { format: 'otio', output_path: path.join(tmp, 'a.xml') }), /must end in \.otio/);
  fails(await call('create_project', { path: path.join(tmp, 'nope', 'x.prproj') }), /folder does not exist/);
  fails(await call('remove_clips', { clips: ['V1:1'], seq: 'Backup' }), /unknown argument seq/);
  fails(await call('export_sequence', { output_path: `${existing}:x.mp4` }), /does not allow/);
  fails(await call('remove_marker', { marker: true }), /must be a number/);
  fails(await call('set_effect_param', { clip: 'V1:1', effect: 'Motion', param: 'Scale', value: { red: 1, green: 2, blue: 3, alpha: 999 } }), /0-255/);

  // Round trips through the fake panel.
  panelOn = true;
  panel(async (cmd) => {
    assert.equal(cmd.server, 'test', 'replies carry the server secret');
    if (cmd.op === 'list_sequences') return [{ name: 'Main', active: true }];
    // A long step: the panel stops polling while it runs, like the real one.
    if (cmd.op === 'export_interchange') { await new Promise((r) => setTimeout(r, 17_000)); return { exported: 'Main' }; }
    if (cmd.op === 'export_frame') {
      // Premiere writes the image a moment after it reports success.
      setTimeout(() => fs.writeFileSync(path.join(cmd.args.folder, cmd.args.filename), PNG_1PX), 700);
      return { width: 1, height: 1 };
    }
    if (cmd.op === 'razor') throw new Error('boom from Premiere');
    return {};
  });
  let r = await call('list_sequences');
  assert.ok(!r.isError, textOf(r));
  assert.equal(JSON.parse(textOf(r))[0].name, 'Main');
  fails(await call('razor', { at: 2, track: 'v1' }), /boom from Premiere/);
  assert.equal(seen.at(-1).args.track, 'V1');
  r = await call('export_frame', { at: 1, output_path: path.join(tmp, 'frame.png') });
  assert.equal(r.content[1]?.type, 'image', JSON.stringify(r).slice(0, 300));
  r = await call('export_sequence', { output_path: path.join(tmp, 'cut.mp4') });
  assert.ok(!r.isError, textOf(r));
  assert.match(seen.at(-1).args.preset_path, /4E49434B_48323634.+Match Source - High bitrate\.epr$/, 'default H.264 preset');
  fails(await call('export_sequence', { output_path: path.join(tmp, 'cut.mxf') }), /Give preset_path/);
  // Same output path twice at once: the second must be refused, never overwrite.
  const twice = await Promise.all([call('export_frame', { at: 1, output_path: path.join(tmp, 'same.png') }), call('export_frame', { at: 1, output_path: path.join(tmp, 'same.png') })]);
  assert.equal(twice.filter((x) => x.isError && /another call is writing it|already exists/.test(textOf(x))).length, 1, 'one of two same-path exports is refused');
  // A call made while the panel is busy waits for it instead of failing with "did not connect".
  const longStep = call('export_interchange', { format: 'otio', output_path: path.join(tmp, 'long.otio') });
  await new Promise((r) => setTimeout(r, 16_000));
  r = await call('list_sequences');
  assert.ok(!r.isError, `call during a busy step: ${textOf(r)}`);
  assert.ok(!(await longStep).isError, 'long step finished');
  const both = await Promise.all([call('list_sequences'), call('get_timeline')]);
  assert.ok(both.every((x) => !x.isError), 'parallel calls');
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('all checks passed');
} catch (e) {
  console.error('FAILED:', e.message);
  code = 1;
} finally {
  panelOn = false;
  srv.kill();
  setTimeout(() => process.exit(code), 200);
}
