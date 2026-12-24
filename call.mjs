#!/usr/bin/env node
// Call Premiere tools from a shell, using the current server.mjs (no chat reconnect needed).
// Usage: node call.mjs '[{"tool":"premiere_status"},{"tool":"quit_premiere"}]'
//    or: node call.mjs steps.json
// Runs the steps in order, prints each result, stops at the first error (exit code 1).
// Don't run it while a chat's premiere connector is mid-call: both use port 47613.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = process.argv[2];
if (!arg) {
  console.error('usage: node call.mjs \'[{"tool":"name","args":{}}]\'  or  node call.mjs steps.json');
  process.exit(2);
}
const steps = JSON.parse(arg.trim().startsWith('[') ? arg : fs.readFileSync(arg, 'utf8'));
if (!Array.isArray(steps) || !steps.every((s) => s && typeof s.tool === 'string')) {
  console.error('steps must be a JSON array of {"tool": "...", "args": {...}}');
  process.exit(2);
}

const srv = spawn(process.execPath, [path.join(HERE, 'server.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] });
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

let code = 0;
try {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'call.mjs', version: '1' } });
  srv.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  for (const s of steps) {
    const m = await rpc('tools/call', { name: s.tool, arguments: s.args || {} });
    const r = m.result || { isError: true, content: [{ type: 'text', text: JSON.stringify(m.error) }] };
    const text = (r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    console.log(`${r.isError ? 'ERROR' : 'ok'} ${s.tool}: ${text}`);
    if (r.isError) { code = 1; break; }
  }
} finally {
  srv.kill();
}
process.exit(code);
