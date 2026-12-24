// Sequence Relay panel. It polls the local MCP server and runs only the operations in OPS below.
// There is deliberately no way to run arbitrary script text.
const ppro = require('premierepro');
const uxp = require('uxp');
const { port, token, serverToken } = window.BRIDGE; // written by setup.mjs
const BASE = `http://127.0.0.1:${port}`;
// The runtime may leave out enums that Adobe's type file lists; fall back to the documented values.
const K = ppro.Constants || {};
const VC = ppro.VideoClipTrackItem || {};
const EM = ppro.EncoderManager || {};
const C = {
  TrackItemType: K.TrackItemType || { EMPTY: VC.TRACKITEMTYPE_EMPTY ?? 0, CLIP: VC.TRACKITEMTYPE_CLIP ?? 1, TRANSITION: VC.TRACKITEMTYPE_TRANSITION ?? 2, PREVIEW: 3, FEEDBACK: 4 },
  MediaType: K.MediaType || { ANY: 0, DATA: 1, VIDEO: 2, AUDIO: 3 },
  ExportType: K.ExportType || { QUEUE_TO_AME: EM.EXPORT_QUEUE_TO_AME, QUEUE_TO_APP: EM.EXPORT_QUEUE_TO_APP, IMMEDIATELY: EM.EXPORT_IMMEDIATELY },
};
// Bins: Constants.ProjectItemType is 27.0+, and 26.3 reports clips/sequences as 1 and bins as 2 (seen live).
// Check the type number and that the item really behaves like a folder.
const PI = ppro.ProjectItem || {};
const BIN_TYPES = new Set(K.ProjectItemType ? [K.ProjectItemType.BIN, K.ProjectItemType.ROOT] : [2, 3, PI.TYPE_BIN, PI.TYPE_ROOT].filter((n) => typeof n === 'number'));
function binOf(it) {
  if (!it || !BIN_TYPES.has(it.type)) return null;
  let f = null;
  try { f = ppro.FolderItem.cast(it); } catch {}
  return f && typeof f.getItems === 'function' ? f : null;
}
function clipOf(it) {
  if (!it || binOf(it)) return null;
  let c = null;
  try { c = ppro.ClipProjectItem.cast(it); } catch {}
  return c && typeof c.isSequence === 'function' ? c : null;
}
async function kindOf(it) {
  if (binOf(it)) return 'bin';
  const c = clipOf(it);
  if (!c) return 'other';
  try { return (await c.isSequence()) ? 'sequence' : 'clip'; } catch { return 'clip'; }
}

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function setStatus(msg, ok) {
  $('status').textContent = msg;
  $('status').className = ok ? 'ok' : 'wait';
}
function logLine(msg) {
  const row = document.createElement('div');
  row.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  $('log').prepend(row);
  while ($('log').childElementCount > 40) $('log').lastElementChild.remove();
}

// ---------- helpers
function T(s) {
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Bad time: ${s}`);
  return ppro.TickTime.createWithSeconds(n);
}
// Snap a timeline time to the sequence's frame grid (getTimebase = ticks per frame), as Premiere's UI does.
async function TF(seq, s) {
  const t = T(s);
  try {
    const tpf = BigInt(String(await seq.getTimebase()));
    if (tpf > 0n) return ppro.TickTime.createWithTicks(((BigInt(t.ticks) + tpf / 2n) / tpf * tpf).toString());
  } catch {}
  return t;
}
const sec = (t) => Math.round(t.seconds * 1000) / 1000;
function text(v, max = 500) {
  const s = String(v ?? '');
  if (s.length > max) throw new Error('Text too long');
  return s;
}

async function project() {
  const p = await ppro.Project.getActiveProject();
  if (!p) throw new Error('No project is open in Premiere');
  return p;
}
async function sequence(p, name) {
  if (!name) {
    const s = await p.getActiveSequence();
    if (!s) throw new Error('No active sequence; pass a sequence name');
    return s;
  }
  const hits = (await p.getSequences()).filter((s) => s.name === name);
  if (hits.length !== 1) throw new Error(hits.length ? `${hits.length} sequences are called "${name}"` : `No sequence called "${name}"`);
  return hits[0];
}
// Every edit is one undo step in Premiere (Edit > Undo "MCP: ...").
function commit(p, label, makeActions) {
  let ok = false;
  p.lockedAccess(() => {
    ok = p.executeTransaction((ca) => {
      for (const a of makeActions()) ca.addAction(a);
    }, `MCP: ${label}`);
  });
  if (!ok) throw new Error(`Premiere refused: ${label}`);
}


async function itemAt(p, itemPath) {
  const parts = text(itemPath, 1000).split('/').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) throw new Error('Empty item path');
  let folder = await p.getRootItem();
  let item = null;
  for (let i = 0; i < parts.length; i++) {
    const shown = parts.slice(0, i + 1).join('/');
    const hits = (await folder.getItems()).filter((x) => x.name === parts[i]);
    if (!hits.length) throw new Error(`"${shown}" not found in the project`);
    if (hits.length > 1) throw new Error(`More than one item is called "${shown}"`);
    item = hits[0];
    if (i < parts.length - 1) {
      folder = binOf(item);
      if (!folder) throw new Error(`"${shown}" is not a bin`);
    }
  }
  return item;
}
async function binAt(p, binPath) {
  if (!binPath) return p.getRootItem();
  const f = binOf(await itemAt(p, binPath));
  if (!f) throw new Error(`"${binPath}" is not a bin`);
  return f;
}

function parseTrack(ref) {
  const m = /^([VA])(\d{1,2})$/i.exec(String(ref || ''));
  if (!m || Number(m[2]) < 1) throw new Error(`Bad track "${ref}"; use V1, V2, A1...`);
  const kind = m[1].toUpperCase();
  return { video: kind === 'V', index: Number(m[2]) - 1, label: kind + m[2] };
}
async function trackOf(seq, t) {
  const count = t.video ? await seq.getVideoTrackCount() : await seq.getAudioTrackCount();
  if (t.index >= count) throw new Error(`${t.label} does not exist (the sequence has ${count})`);
  return t.video ? seq.getVideoTrack(t.index) : seq.getAudioTrack(t.index);
}
const clipsOf = (track) => track.getTrackItems(C.TrackItemType.CLIP, false);
// TrackItemSelection.createWithTrackItems is missing in 26.3, so fall back to building it item by item.
// A selection from createEmptySelection only lives inside its callback, so `use` runs there and must be synchronous.
function withSelection(items, use) {
  const TS = ppro.TrackItemSelection;
  if (TS && typeof TS.createWithTrackItems === 'function') return use(TS.createWithTrackItems(items));
  if (!TS || typeof TS.createEmptySelection !== 'function') throw new Error(`Clip selections are not available in this Premiere version (${uxp.host.version})`);
  let out, err = null, ran = false;
  const ok = TS.createEmptySelection((sel) => {
    ran = true;
    try {
      for (const it of items) if (sel.addItem(it, true) === false) throw new Error('Premiere would not add a clip to the selection');
      out = use(sel);
    } catch (e) { err = e; }
  });
  if (err) throw err;
  if (!ok || !ran) throw new Error('Premiere could not create a clip selection');
  return out;
}
async function clipAt(seq, ref) {
  const m = /^([VA]\d{1,2}):(\d{1,4})$/i.exec(String(ref || ''));
  if (!m) throw new Error(`Bad clip ref "${ref}"; use a ref from get_timeline, like V1:2`);
  const items = await clipsOf(await trackOf(seq, parseTrack(m[1])));
  const clip = items[Number(m[2]) - 1];
  if (!clip) throw new Error(`${ref} not found (that track has ${items.length} clips)`);
  return clip;
}

// Razor for builds without createRazorTrackAction: trim the clip, clone it into the space that
// frees, then slip the clone's source in steps that never leave space the clip already owned.
async function razorClip(p, ed, tr, c, label, t) {
  const s = (await c.getStartTime()).seconds, e = (await c.getEndTime()).seconds, si = (await c.getInPoint()).seconds;
  const L1 = t - s, L2 = e - t, m = Math.min(L1, L2);
  // Premiere sizes every action in a transaction from the state before it starts, so each step that depends on the last is its own commit.
  let n = 0;
  const step = (f) => commit(p, `razor ${label} ${++n}`, () => [f()]);
  step(() => c.createSetEndAction(S(s + m)));
  step(() => ed.createCloneTrackItemAction(c, S(t - s), 0, 0, true, false));
  let copy = null;
  for (const x of await clipsOf(tr)) if (Math.abs((await x.getStartTime()).seconds - t) < 0.05) copy = x;
  if (!copy) throw new Error(`Cut ${label}: the copy did not appear; undo twice to restore the clip`);
  if (m === L1) step(() => copy.createSetEndAction(S(e))); // copy now spans t..e
  const room = L1 - L2; // free space before the copy, while the original is still short
  for (let inPt = si, left = L1; left > 1e-6;) {
    const d = room >= 0.9 * L2 ? Math.min(left, room) : Math.min(left, 0.9 * L2);
    const at = inPt + d;
    if (room >= 0.9 * L2) { step(() => copy.createMoveAction(S(-d))); step(() => copy.createSetEndAction(S(e))); step(() => copy.createSetInPointAction(S(at))); }
    else { step(() => copy.createSetInPointAction(S(at))); step(() => copy.createMoveAction(S(-d))); step(() => copy.createSetEndAction(S(e))); }
    inPt = at; left -= d;
  }
  step(() => c.createSetEndAction(S(t)));
  return n;
}

// ---------- the only operations the panel will run
// Premiere reports an unset In/Out point as -400000 seconds.
const inOut = (t) => { const s = sec(t); return s <= -399999 ? null : s; };
const OPS = {
  async status() {
    const p = await ppro.Project.getActiveProject();
    const s = p ? await p.getActiveSequence() : null;
    const enums = ['TrackItemType', 'MediaType', 'ExportType'].filter((k) => !K[k]);
    return { premiere: uxp.host.version, project: p ? p.name : null, projectPath: p ? p.path : null, activeSequence: s ? s.name : null, fallbackEnums: enums.length ? enums : undefined };
  },

  async list_sequences() {
    const p = await project();
    const active = await p.getActiveSequence();
    const id = active && active.guid ? String(active.guid) : null;
    return (await p.getSequences()).map((s) => ({ name: s.name, active: !!active && (id ? String(s.guid) === id : s.name === active.name) }));
  },

  async list_project_items({ bin, depth }) {
    const p = await project();
    const out = [];
    const max = 1000;
    async function walk(folder, prefix, level) {
      for (const it of await folder.getItems()) {
        if (out.length >= max) return;
        const path = prefix ? `${prefix}/${it.name}` : it.name;
        out.push({ path, type: await kindOf(it) });
        const sub = level < depth ? binOf(it) : null;
        if (sub) await walk(sub, path, level + 1);
      }
    }
    await walk(await binAt(p, bin), bin ? text(bin, 1000) : '', 1);
    return { items: out, truncated: out.length >= max };
  },

  async get_timeline({ sequence: name, track: only }) {
    const p = await project();
    const seq = await sequence(p, name);
    const want = only ? parseTrack(only).label : null;
    const tracks = [];
    let total = 0;
    for (const video of [true, false]) {
      const n = video ? await seq.getVideoTrackCount() : await seq.getAudioTrackCount();
      for (let i = 0; i < n; i++) {
        const tr = video ? await seq.getVideoTrack(i) : await seq.getAudioTrack(i);
        const label = (video ? 'V' : 'A') + (i + 1);
        if (want && label !== want) continue;
        const clips = [];
        const items = await clipsOf(tr);
        for (let k = 0; k < items.length && total < 1000; k++, total++) {
          const c = items[k];
          clips.push({
            ref: `${label}:${k + 1}`,
            name: await c.getName(),
            start: sec(await c.getStartTime()),
            end: sec(await c.getEndTime()),
            source_in: sec(await c.getInPoint()),
            source_out: sec(await c.getOutPoint()),
            enabled: !(await c.isDisabled()),
          });
        }
        tracks.push({ track: label, name: tr.name, muted: await tr.isMuted(), clips });
      }
    }
    return {
      sequence: seq.name,
      duration: sec(await seq.getEndTime()),
      playhead: sec(await seq.getPlayerPosition()),
      in: inOut(await seq.getInPoint()),
      out: inOut(await seq.getOutPoint()),
      tracks,
      truncated: total >= 1000,
    };
  },

  async list_markers({ sequence: name }) {
    const p = await project();
    const seq = await sequence(p, name);
    const markers = await ppro.Markers.getMarkers(seq);
    return markers.getMarkers().map((m) => ({ name: m.getName(), start: sec(m.getStart()), duration: sec(m.getDuration()), comment: m.getComments(), type: m.getType() }));
  },

  async import_files({ paths, bin }) {
    const p = await project();
    const target = await binAt(p, bin);
    const ok = await p.importFiles(paths.map((x) => text(x, 1000)), true, target, false);
    if (!ok) throw new Error('Premiere could not import those files');
    return { imported: paths.length };
  },

  async create_bin({ name, parent }) {
    const p = await project();
    const par = await binAt(p, parent);
    const n = text(name, 200);
    commit(p, 'create bin', () => [par.createBinAction(n, true)]);
    return { created: n };
  },

  async create_sequence({ name, clips, bin }) {
    const p = await project();
    const n = text(name, 200);
    const dest = bin ? await binAt(p, bin) : undefined;
    let seq;
    if (clips && clips.length) {
      const items = [];
      for (const c of clips) items.push(clipItem(await itemAt(p, c), c));
      // Premiere rejects an undefined bin argument ("Illegal Parameter type"), so leave it out.
      seq = await (dest ? p.createSequenceFromMedia(n, items, dest) : p.createSequenceFromMedia(n, items));
    } else {
      seq = await p.createSequence(n);
      // createSequence has no bin argument, so move the new sequence's item there.
      if (seq && dest) {
        try { const pi = await seq.getProjectItem(); commit(p, 'move sequence', () => [pi.getParentBin().createMoveItemAction(pi, dest)]); }
        catch (e) { return { created: seq.name, note: `Created, but could not move it into "${bin}": ${e.message}` }; }
      }
    }
    if (!seq) throw new Error('Premiere did not create the sequence');
    return { created: seq.name };
  },

  async open_sequence({ sequence: name }) {
    const p = await project();
    const seq = await sequence(p, name);
    const opened = await p.openSequence(seq);
    const activated = await p.setActiveSequence(seq);
    const now = await p.getActiveSequence();
    if (!now || String(now.guid) !== String(seq.guid)) throw new Error(`Premiere did not make "${seq.name}" active (open: ${opened}, activate: ${activated})`);
    return { active: seq.name };
  },

  async add_clip({ item, at, video_track, audio_track, mode, sequence: name }) {
    const p = await project();
    const seq = await sequence(p, name);
    const it = await itemAt(p, item);
    const v = parseTrack(video_track || 'V1');
    const a = parseTrack(audio_track || 'A1');
    if (!v.video || a.video) throw new Error('video_track must be V..., audio_track must be A...');
    const ed = ppro.SequenceEditor.getEditor(seq);
    const time = await TF(seq, at);
    const insert = mode === 'insert';
    commit(p, insert ? 'insert clip' : 'overwrite clip', () => [
      insert ? ed.createInsertProjectItemAction(it, time, v.index, a.index, false) : ed.createOverwriteItemAction(it, time, v.index, a.index),
    ]);
    return { placed: item, at: Number(at), video_track: v.label, audio_track: a.label, mode: insert ? 'insert' : 'overwrite' };
  },

  async edit_clip(a) {
    const p = await project();
    const seq = await sequence(p, a.sequence);
    const c = await clipAt(seq, a.clip);
    const has = (k) => a[k] !== undefined && a[k] !== null;
    // Build every time value first, so bad input fails before the transaction starts.
    const moveBy = has('move_to') ? (await TF(seq, a.move_to)).subtract(await c.getStartTime()) : null;
    const start = has('start') ? await TF(seq, a.start) : null;
    const end = has('end') ? await TF(seq, a.end) : null;
    const srcIn = has('source_in') ? T(a.source_in) : null;
    const srcOut = has('source_out') ? T(a.source_out) : null;
    const newName = has('name') ? text(a.name, 200) : null;
    const changed = ['move_to', 'start', 'end', 'source_in', 'source_out', 'enabled', 'name'].filter(has);
    if (!changed.length) throw new Error('Nothing to change');
    // Premiere sizes each action from the state before the transaction, so timing edits run one commit each, in this order.
    const steps = [moveBy && (() => c.createMoveAction(moveBy)), start && (() => c.createSetStartAction(start)), end && (() => c.createSetEndAction(end)),
      srcIn && (() => c.createSetInPointAction(srcIn)), srcOut && (() => c.createSetOutPointAction(srcOut))].filter(Boolean);
    for (const f of steps) commit(p, 'edit clip', () => [f()]);
    if (has('enabled') || newName !== null) commit(p, 'edit clip', () => [...(has('enabled') ? [c.createSetDisabledAction(!a.enabled)] : []), ...(newName !== null ? [c.createSetNameAction(newName)] : [])]);
    return { clip: a.clip, changed, undo_steps: steps.length + (has('enabled') || newName !== null ? 1 : 0) };
  },

  async remove_clips({ clips, ripple, sequence: name }) {
    const p = await project();
    const seq = await sequence(p, name);
    const items = [];
    for (const r of clips) items.push(await clipAt(seq, r));
    const ed = ppro.SequenceEditor.getEditor(seq);
    withSelection(items, (sel) => commit(p, ripple ? 'ripple delete' : 'remove clips', () => [ed.createRemoveItemsAction(sel, !!ripple, C.MediaType.ANY, false)]));
    return { removed: clips.length, ripple: !!ripple };
  },

  async razor({ at, track, sequence: name }) {
    const p = await project();
    const seq = await sequence(p, name);
    const ed = ppro.SequenceEditor.getEditor(seq);
    const time = await TF(seq, at);
    at = time.seconds;
    if (typeof ed.createRazorTrackAction === 'function') {
      if (track) {
        const t = parseTrack(track);
        await trackOf(seq, t);
        commit(p, 'razor', () => [ed.createRazorTrackAction(t.video ? C.MediaType.VIDEO : C.MediaType.AUDIO, t.index, time, true, C.MediaType.VIDEO)]);
      } else {
        commit(p, 'razor all tracks', () => [
          ed.createRazorAllTracksAction(C.MediaType.VIDEO, time, C.MediaType.VIDEO),
          ed.createRazorAllTracksAction(C.MediaType.AUDIO, time, C.MediaType.VIDEO),
        ]);
      }
      return { cut_at: Number(at), track: track || 'all' };
    }
    // 26.3 has no razor action, so cut each clip under the playhead ourselves.
    const tracks = [];
    if (track) tracks.push(parseTrack(track));
    else for (const video of [true, false]) {
      const n = video ? await seq.getVideoTrackCount() : await seq.getAudioTrackCount();
      for (let i = 0; i < n; i++) tracks.push({ video, index: i, label: (video ? 'V' : 'A') + (i + 1) });
    }
    const cut = [];
    let steps = 0;
    for (const t of tracks) {
      const tr = await trackOf(seq, t);
      for (const c of await clipsOf(tr)) {
        const s = (await c.getStartTime()).seconds, e = (await c.getEndTime()).seconds;
        if (Number(at) - s > 0.02 && e - Number(at) > 0.02) { steps += await razorClip(p, ed, tr, c, t.label, Number(at)); cut.push(t.label); break; }
      }
    }
    if (!cut.length) throw new Error(`No clip crosses ${at} s${track ? ' on ' + track : ''}`);
    return { cut_at: Number(at), tracks: cut, undo_steps: steps, note: 'This Premiere version has no razor action, so each cut is made from trims, a copy and a slip, one undo step each.' };
  },

  async add_marker({ at, name, comment, duration, sequence: n }) {
    const p = await project();
    const seq = await sequence(p, n);
    const markers = await ppro.Markers.getMarkers(seq);
    const st = await TF(seq, at);
    const du = await TF(seq, duration || 0);
    const nm = text(name, 200);
    const cm = text(comment, 2000);
    commit(p, 'add marker', () => [markers.createAddMarkerAction(nm, 'Comment', st, du, cm)]);
    return { marker: nm, at: Number(at) };
  },

  async set_playhead({ at, sequence: n }) {
    const p = await project();
    const seq = await sequence(p, n);
    if (!(await seq.setPlayerPosition(await TF(seq, at)))) throw new Error('Premiere did not move the playhead');
    return { playhead: Number(at) };
  },

  async set_in_out({ in: i, out: o, sequence: n }) {
    if (!(Number(o) > Number(i))) throw new Error('out must be after in');
    const p = await project();
    const seq = await sequence(p, n);
    const ti = await TF(seq, i);
    const to = await TF(seq, o);
    commit(p, 'set in/out', () => [seq.createSetInPointAction(ti), seq.createSetOutPointAction(to)]);
    return { in: Number(i), out: Number(o) };
  },

  async duplicate_sequence({ sequence: n }) {
    const p = await project();
    const seq = await sequence(p, n);
    const before = new Set((await p.getSequences()).map((s) => s.name));
    commit(p, 'duplicate sequence', () => [seq.createCloneAction()]);
    const added = (await p.getSequences()).map((s) => s.name).filter((x) => !before.has(x));
    return { copy_of: seq.name, new_sequences: added };
  },

  async save_project() {
    const p = await project();
    if (!(await p.save())) throw new Error('Premiere could not save the project');
    return { saved: p.path };
  },

  async open_project({ path }) {
    const p = await ppro.Project.open(text(path, 1000));
    if (!p) throw new Error('Premiere could not open the project');
    return { project: p.name, path: p.path };
  },

  async create_project({ path }) {
    const p = await ppro.Project.createProject(text(path, 1000));
    if (!p) throw new Error('Premiere could not create the project');
    return { project: p.name, path: p.path };
  },

  async export_sequence({ output_path, preset_path, range, sequence: n }) {
    const p = await project();
    const seq = await sequence(p, n);
    const em = ppro.EncoderManager.getManager();
    const out = text(output_path, 1000);
    const preset = preset_path ? text(preset_path, 1000) : undefined;
    if (preset && typeof ppro.EncoderManager.getExportFileExtension === 'function') {
      let ext = '';
      try { ext = String((await ppro.EncoderManager.getExportFileExtension(seq, preset)) || '').replace(/^\./, '').toLowerCase(); } catch {}
      if (ext && !out.toLowerCase().endsWith(`.${ext}`)) throw new Error(`This preset makes .${ext} files; give an output_path ending in .${ext}`);
    }
    const ok = await em.exportSequence(seq, C.ExportType.IMMEDIATELY, out, preset, range !== 'in_out');
    if (!ok) throw new Error('Premiere reported that the export failed');
    return { exported: seq.name, to: output_path };
  },

  async export_frame({ at, folder, filename, width, height, sequence: n }) {
    const p = await project();
    const seq = await sequence(p, n);
    const size = await seq.getFrameSize();
    const rw = Number(width) || 0, rh = Number(height) || 0;
    // Keep the sequence's aspect ratio when only one side is given.
    const w = Math.min(8192, Math.round(rw || (rh ? (size.width * rh) / size.height : size.width)));
    const h = Math.min(8192, Math.round(rh || (rw ? (size.height * rw) / size.width : size.height)));
    const ok = await ppro.Exporter.exportSequenceFrame(seq, await TF(seq, at), text(filename, 300), text(folder, 1000), w, h);
    if (!ok) throw new Error('Premiere could not export the frame');
    return { width: w, height: h };
  },
};

// ---------- poll loop
// ---------- more operations (effects, keyframes, transitions, items, markers, tracks, analysis, interchange)
// Some of these APIs only exist in newer Premiere builds, so each one checks first and says so plainly.
function need(obj, fn, what) {
  if (!obj || typeof obj[fn] !== 'function') throw new Error(`${what} is not available in this Premiere version (${uxp.host.version})`);
}
const TICKS_PER_SECOND = 254016000000;
const S = (n) => ppro.TickTime.createWithSeconds(Number(n)); // may be negative (offsets)
async function clipCtx(a) {
  const p = await project();
  const seq = await sequence(p, a.sequence);
  const c = await clipAt(seq, a.clip);
  return { p, seq, c, video: /^V/i.test(String(a.clip)) };
}
async function chainOf(c) {
  need(c, 'getComponentChain', 'Reading clip effects');
  const chain = await c.getComponentChain();
  if (!chain) throw new Error('This clip has no effect chain');
  return chain;
}
async function components(chain) {
  const out = [];
  for (let i = 0; i < chain.getComponentCount(); i++) {
    const comp = chain.getComponentAtIndex(i);
    out.push({ comp, index: i + 1, name: await comp.getDisplayName(), match: await comp.getMatchName() });
  }
  return out;
}
async function findComponent(chain, ref) {
  const all = await components(chain);
  const n = Number(ref);
  let hit;
  if (Number.isInteger(n) && n >= 1) hit = all[n - 1];
  else {
    const r = String(ref).toLowerCase();
    const hits = all.filter((x) => x.name.toLowerCase() === r || x.match.toLowerCase() === r);
    if (hits.length > 1) throw new Error(`More than one effect called "${ref}" on this clip; use its number from get_clip_effects`);
    hit = hits[0];
  }
  if (!hit) throw new Error(`Effect "${ref}" is not on this clip. It has: ${all.map((x) => `${x.index}. ${x.name}`).join(', ')}`);
  return hit;
}
function findParam(comp, ref) {
  const count = comp.getParamCount();
  const n = Number(ref);
  if (Number.isInteger(n) && n >= 1 && n <= count) return comp.getParam(n - 1);
  const names = [];
  for (let i = 0; i < count; i++) {
    const prm = comp.getParam(i);
    if ((prm.displayName || '').toLowerCase() === String(ref).toLowerCase()) return prm;
    names.push(`${i + 1}. ${prm.displayName}`);
  }
  throw new Error(`Parameter "${ref}" not found. This effect has: ${names.join(', ')}`);
}
function toParamValue(v) {
  if (Array.isArray(v) && v.length === 2) return new ppro.PointF(Number(v[0]), Number(v[1]));
  if (v && typeof v === 'object' && 'red' in v) return new ppro.Color(v.red / 255, v.green / 255, v.blue / 255, (v.alpha ?? 255) / 255); // ppro.Color takes 0-1
  return v;
}
function fromParamValue(v) {
  if (v === null || typeof v !== 'object') return v; // numbers, strings, booleans: 'in' throws on primitives
  if (typeof v.getText === 'function') return { text: v.getText() };
  if ('red' in v && 'green' in v) return { red: Math.round(v.red * 255), green: Math.round(v.green * 255), blue: Math.round(v.blue * 255), alpha: Math.round(v.alpha * 255) };
  if ('x' in v && 'y' in v && typeof v.x === 'number') return [v.x, v.y];
  if ('value' in v) return fromParamValue(v.value);
  return v;
}
// shortcut: keyframe times are assumed to be source-media time (ExtendScript's convention); verified by readback.
async function paramClock(c) {
  const start = (await c.getStartTime()).seconds;
  const inPt = (await c.getInPoint()).seconds;
  return { toParam: (t) => S(Number(t) - start + inPt), toTimeline: (tt) => Math.round((tt.seconds - inPt + start) * 1000) / 1000 };
}
async function readParam(prm, clock, atTimeline) {
  const out = { name: prm.displayName };
  try {
    out.animated = prm.isTimeVarying();
    out.value = fromParamValue(out.animated ? await prm.getValueAtTime(clock.toParam(atTimeline)) : await prm.getStartValue());
    if (out.animated) out.keyframes = prm.getKeyframeListAsTickTimes().slice(0, 50).map(clock.toTimeline);
  } catch (e) {
    out.value = `(unreadable: ${String((e && e.message) || e).slice(0, 80)})`;
  }
  return out;
}
const parentPath = (path) => String(path).split('/').map((s) => s.trim()).filter(Boolean).slice(0, -1).join('/');
async function itemsAt(p, paths) {
  const out = [];
  for (const x of paths) out.push(await itemAt(p, x));
  return out;
}
function clipItem(it, path) {
  const c = clipOf(it);
  if (!c) throw new Error(`"${path}" is not a clip`);
  return c;
}
async function refOf(seq, item) {
  const idx = await item.getTrackIndex();
  const video = typeof item.createAddVideoTransitionAction === 'function';
  const tr = video ? await seq.getVideoTrack(idx) : await seq.getAudioTrack(idx);
  const start = (await item.getStartTime()).seconds;
  const list = await clipsOf(tr);
  for (let k = 0; k < list.length; k++) if (Math.abs((await list[k].getStartTime()).seconds - start) < 1e-6) return `${video ? 'V' : 'A'}${idx + 1}:${k + 1}`;
  return null;
}
async function clipKeys(seq) {
  const keys = new Set();
  for (const video of [true, false]) {
    const n = video ? await seq.getVideoTrackCount() : await seq.getAudioTrackCount();
    for (let i = 0; i < n; i++) for (const c of await clipsOf(video ? await seq.getVideoTrack(i) : await seq.getAudioTrack(i))) keys.add(`${video ? 'V' : 'A'}${i + 1}@${(await c.getStartTime()).seconds}`);
  }
  return keys;
}
async function newClipRefs(seq, before) {
  const out = [];
  for (const video of [true, false]) {
    const n = video ? await seq.getVideoTrackCount() : await seq.getAudioTrackCount();
    for (let i = 0; i < n; i++) {
      const list = await clipsOf(video ? await seq.getVideoTrack(i) : await seq.getAudioTrack(i));
      for (let k = 0; k < list.length; k++) {
        if (!before.has(`${video ? 'V' : 'A'}${i + 1}@${(await list[k].getStartTime()).seconds}`)) out.push(`${video ? 'V' : 'A'}${i + 1}:${k + 1}`);
      }
    }
  }
  return out;
}
function markerColor(name) {
  const M = K.MarkerColor;
  // Prefer Premiere's own enum (no WHITE; MAGENTA is 26.5+, MAGNETA before). The fallback is the ExtendScript 8-colour index.
  const idx = M ? { green: M.GREEN, red: M.RED, magenta: M.MAGENTA ?? M.MAGNETA, orange: M.ORANGE, yellow: M.YELLOW, blue: M.BLUE, cyan: M.CYAN }
    : { green: 0, red: 1, magenta: 2, orange: 3, yellow: 4, white: 5, blue: 6, cyan: 7 };
  const key = String(name).toLowerCase();
  if (idx[key] === undefined) throw new Error(`Unknown marker colour "${name}"; use ${Object.keys(idx).filter((k) => idx[k] !== undefined).join(', ')}`);
  return idx[key];
}
async function markerAt(seq, index) {
  const markers = await ppro.Markers.getMarkers(seq);
  const list = markers.getMarkers();
  const m = list[Number(index) - 1];
  if (!m) throw new Error(`Marker ${index} not found (there are ${list.length}); numbers come from list_markers`);
  return { markers, m };
}
// Newer builds return MogrtText from getStartValue; 26.3 wraps the value in Keyframe.value(.value), where a text
// param holds JSON (Premiere text layer: mTextParam.mStyleSheet.mText; AE template control: textEditValue).
function textSetter(v) {
  for (let o = v, k = 0; o !== null && o !== undefined && k < 3; o = typeof o === 'object' ? o.value : undefined, k++) {
    if (typeof o.setText === 'function') { const m = o; return (t) => (m.setText(t), m); }
    if (typeof o === 'string' && /"(mText|textEditValue)"\s*:/.test(o)) {
      const raw = o, i = raw.indexOf('{'), e = raw.lastIndexOf('}') + 1;
      return (t) => {
        const j = JSON.parse(raw.slice(i, e));
        if (j.mTextParam && j.mTextParam.mStyleSheet) j.mTextParam.mStyleSheet.mText = t;
        else if ('textEditValue' in j) j.textEditValue = t;
        else throw new Error('Unrecognised text value; inspect it with get_clip_effects');
        const body = JSON.stringify(j);
        let head = raw.slice(0, i);
        // Saved text layers are [uint64 LE byte count][UTF-16 JSON]; if that header comes through as 4 chars, keep it in step.
        if (head.length === 4 && head.charCodeAt(0) + head.charCodeAt(1) * 65536 === (e - i) * 2) head = String.fromCharCode((body.length * 2) & 0xffff, (body.length * 2) >>> 16, 0, 0);
        return head + body + raw.slice(e);
      };
    }
  }
  return null;
}
async function findTextParam(vid) {
  const seen = [];
  for (const x of await components(await vid.getComponentChain())) {
    for (let i = 0; i < x.comp.getParamCount(); i++) {
      const prm = x.comp.getParam(i);
      let cur = null, err = '';
      try { cur = await prm.getStartValue(); } catch (e) { err = 'error ' + String((e && e.message) || e).slice(0, 40); }
      const set = textSetter(cur);
      if (set) return { prm, set };
      const inner = cur && typeof cur === 'object' ? cur.value : cur;
      seen.push(`${x.name}/${prm.displayName}:${err || typeof (inner && typeof inner === 'object' ? inner.value : inner)}`);
    }
  }
  return { missing: seen.slice(0, 40).join(', ') };
}

Object.assign(OPS, {
  async capabilities() {
    const have = (o, f) => !!o && typeof o[f] === 'function';
    return {
      premiere: uxp.host.version,
      clip_speed: have(ppro.ClipSpeed, 'createSetClipSpeedAction'),
      scene_detection: have(ppro.SequenceUtils, 'performSceneEditDetectionOnSelection') && (have(ppro.TrackItemSelection, 'createWithTrackItems') || have(ppro.TrackItemSelection, 'createEmptySelection')),
      transcription: have(ppro.Transcript, 'transcribeClipProjectItem'),
      interchange_export: have(ppro.ProjectConverter, 'exportAsFinalCutProXML'),
      mattes: have(ppro.ProjectActions, 'createColorMatteProjectItemAction'),
      adjustment_layers: have(ppro.ProjectActions, 'createAdjustmentLayerProjectItemAction'),
      transitions: have(ppro.TransitionFactory, 'createVideoTransition'),
      video_effects: have(ppro.VideoFilterFactory, 'createComponent'),
      audio_effects: have(ppro.AudioFilterFactory, 'createComponentByDisplayName'),
      mogrt_text_object: typeof ppro.MogrtText === 'function',
      clip_selection: have(ppro.TrackItemSelection, 'createWithTrackItems') || have(ppro.TrackItemSelection, 'createEmptySelection'),
      work_area: have(ppro.WorkAreaUtils, 'setWorkAreaInOutPoints'),
    };
  },

  async list_effects({ kind, filter }) {
    let names;
    if (kind === 'audio') {
      need(ppro.AudioFilterFactory, 'getDisplayNames', 'Listing audio effects');
      names = (await ppro.AudioFilterFactory.getDisplayNames()).map((n) => ({ name: n }));
    } else if (kind === 'transition') {
      need(ppro.TransitionFactory, 'getVideoTransitionMatchNames', 'Listing transitions');
      names = (await ppro.TransitionFactory.getVideoTransitionMatchNames()).map((n) => ({ name: n }));
    } else {
      need(ppro.VideoFilterFactory, 'getDisplayNames', 'Listing video effects');
      const shown = await ppro.VideoFilterFactory.getDisplayNames();
      const match = await ppro.VideoFilterFactory.getMatchNames();
      names = shown.map((n, i) => ({ name: n, match: shown.length === match.length ? match[i] : undefined }));
    }
    const f = filter ? String(filter).toLowerCase() : '';
    const hits = f ? names.filter((x) => x.name.toLowerCase().includes(f) || (x.match || '').toLowerCase().includes(f)) : names;
    return { kind: kind || 'video', total: hits.length, items: hits.slice(0, 400), truncated: hits.length > 400 };
  },

  async get_clip_effects(a) {
    const { c } = await clipCtx(a);
    const clock = await paramClock(c);
    const at = a.at !== undefined && a.at !== null ? Number(a.at) : (await c.getStartTime()).seconds;
    const effects = [];
    for (const x of await components(await chainOf(c))) {
      const params = [];
      for (let i = 0; i < Math.min(x.comp.getParamCount(), 60); i++) params.push({ index: i + 1, ...(await readParam(x.comp.getParam(i), clock, at)) });
      effects.push({ index: x.index, name: x.name, match: x.match, params });
    }
    const info = { clip: a.clip, name: await c.getName(), values_at: at, effects };
    try { info.speed = await c.getSpeed(); info.reversed = await c.isSpeedReversed(); } catch {}
    return info;
  },

  async apply_effect(a) {
    const p = await project();
    const seq = await sequence(p, a.sequence);
    const name = text(a.effect, 300);
    const audio = /^A/i.test(String(a.clips[0]));
    if (a.clips.some((r) => /^A/i.test(String(r)) !== audio)) throw new Error('Apply video effects to V clips and audio effects to A clips, in separate calls');
    let match = null;
    if (!audio) {
      need(ppro.VideoFilterFactory, 'createComponent', 'Applying video effects');
      const shown = await ppro.VideoFilterFactory.getDisplayNames();
      const matches = await ppro.VideoFilterFactory.getMatchNames();
      const i = shown.findIndex((n) => n.toLowerCase() === name.toLowerCase());
      match = matches.includes(name) ? name : i >= 0 && shown.length === matches.length ? matches[i] : null;
      if (!match) throw new Error(`No video effect called "${name}"; find the exact name with list_effects`);
    } else need(ppro.AudioFilterFactory, 'createComponentByDisplayName', 'Applying audio effects');
    const jobs = [];
    for (const r of a.clips) {
      const c = await clipAt(seq, r);
      const comp = audio ? await ppro.AudioFilterFactory.createComponentByDisplayName(name, c) : await ppro.VideoFilterFactory.createComponent(match);
      if (!comp) throw new Error(`Premiere could not create "${name}"`);
      jobs.push({ chain: await chainOf(c), comp });
    }
    commit(p, `apply ${name}`, () => jobs.map((j) => j.chain.createAppendComponentAction(j.comp)));
    return { applied: name, clips: a.clips };
  },

  async remove_effect(a) {
    const { p, c } = await clipCtx(a);
    const chain = await chainOf(c);
    const hit = await findComponent(chain, a.effect);
    commit(p, `remove ${hit.name}`, () => [chain.createRemoveComponentAction(hit.comp)]);
    return { removed: hit.name, clip: a.clip };
  },

  async set_effect_param(a) {
    const { p, c } = await clipCtx(a);
    const hit = await findComponent(await chainOf(c), a.effect);
    const prm = findParam(hit.comp, a.param);
    const clock = await paramClock(c);
    let value = toParamValue(a.value);
    if (typeof a.value === 'string') {
      const set = textSetter(await prm.getStartValue());
      if (set) value = set(a.value); // template / text-layer Source Text: change only the words, keep the styling
    }
    const keyed = a.at !== undefined && a.at !== null;
    const time = keyed ? clock.toParam(a.at) : null;
    if (keyed && !(await prm.areKeyframesSupported())) throw new Error(`"${prm.displayName}" cannot be keyframed`);
    if (!keyed && prm.isTimeVarying() && a.animated !== false) throw new Error(`"${prm.displayName}" is animated. Pass at to set a keyframe, or animated:false to replace the animation with one value`);
    commit(p, `set ${hit.name} ${prm.displayName}`, () => {
      const kf = prm.createKeyframe(value);
      if (keyed) {
        kf.position = time;
        return [...(prm.isTimeVarying() ? [] : [prm.createSetTimeVaryingAction(true)]), prm.createAddKeyframeAction(kf)];
      }
      return [...(prm.isTimeVarying() ? [prm.createSetTimeVaryingAction(false)] : []), prm.createSetValueAction(kf, true)];
    });
    return { clip: a.clip, effect: hit.name, ...(await readParam(prm, clock, keyed ? Number(a.at) : (await c.getStartTime()).seconds)) };
  },

  async remove_keyframes(a) {
    const { p, c } = await clipCtx(a);
    const hit = await findComponent(await chainOf(c), a.effect);
    const prm = findParam(hit.comp, a.param);
    const clock = await paramClock(c);
    const from = clock.toParam(a.at);
    const to = a.to !== undefined && a.to !== null ? clock.toParam(a.to) : null;
    commit(p, 'remove keyframes', () => [to ? prm.createRemoveKeyframeRangeAction(from, to, true) : prm.createRemoveKeyframeAction(from, true)]);
    return { clip: a.clip, effect: hit.name, ...(await readParam(prm, clock, Number(a.at))) };
  },

  async add_transition(a) {
    const p = await project();
    const seq = await sequence(p, a.sequence);
    need(ppro.TransitionFactory, 'createVideoTransition', 'Adding transitions');
    const all = await ppro.TransitionFactory.getVideoTransitionMatchNames();
    const want = String(a.transition || 'cross dissolve').toLowerCase();
    const match = all.find((m) => m.toLowerCase() === want) || all.find((m) => m.toLowerCase().includes(want));
    if (!match) throw new Error(`No transition matching "${a.transition}"; see list_effects with kind "transition"`);
    const dur = a.duration !== undefined && a.duration !== null ? T(a.duration) : null;
    const edges = a.edge === 'both' ? ['start', 'end'] : [a.edge === 'start' ? 'start' : 'end'];
    const makeOpts = () => {
      try { return new ppro.AddTransitionOptions(); } catch { return ppro.AddTransitionOptions(); }
    };
    const jobs = [];
    for (const r of a.clips) {
      if (!/^V/i.test(String(r))) throw new Error(`${r}: transitions here are video only (V clips)`);
      const c = await clipAt(seq, r);
      for (const edge of edges) {
        const tr = await ppro.TransitionFactory.createVideoTransition(match);
        const opt = makeOpts();
        opt.setApplyToStart(edge === 'start');
        if (dur) opt.setDuration(dur);
        if (a.single_sided !== undefined) opt.setForceSingleSided(!!a.single_sided);
        jobs.push({ c, tr, opt });
      }
    }
    commit(p, `add ${match}`, () => jobs.map((j) => j.c.createAddVideoTransitionAction(j.tr, j.opt)));
    return { transition: match, clips: a.clips, edge: a.edge || 'end' };
  },

  async remove_transition(a) {
    const { p, c, video } = await clipCtx(a);
    if (!video) throw new Error('Transitions here are video only (V clips)');
    const pos = (K.TransitionPosition || { START: 0, END: 1 })[a.edge === 'start' ? 'START' : 'END'];
    commit(p, 'remove transition', () => [c.createRemoveVideoTransitionAction(pos)]);
    return { clip: a.clip, edge: a.edge === 'start' ? 'start' : 'end' };
  },

  async set_speed(a) {
    need(ppro.ClipSpeed, 'createSetClipSpeedAction', 'Changing clip speed');
    const p = await project();
    const seq = await sequence(p, a.sequence);
    const items = [];
    for (const r of a.clips) items.push(await clipAt(seq, r));
    const jobs = [];
    for (const c of items) {
      const o = new ppro.ClipSpeedOptions();
      if (a.speed !== undefined) {
        // shortcut: assumes setSpeed takes a multiplier (1 = 100%); the reply reads the speed back to confirm.
        const to = Number(a.speed) / 100;
        o.setSpeed(to);
        o.setDuration(S(((await c.getDuration()).seconds * Math.abs(await c.getSpeed())) / to)); // keep the used source range
      }
      if (a.reverse !== undefined) o.setReverseSpeed(!!a.reverse);
      if (a.ripple !== undefined) o.setRippleEdit(!!a.ripple);
      if (a.keep_pitch !== undefined) o.setMaintainAudioPitch(!!a.keep_pitch);
      jobs.push({ c, o });
    }
    for (const j of jobs) withSelection([j.c], (sel) => commit(p, 'change speed', () => [ppro.ClipSpeed.createSetClipSpeedAction(sel, j.o)])); // one undo step per clip
    return { clips: a.clips, speed_now: await items[0].getSpeed(), reversed_now: await items[0].isSpeedReversed() };
  },

  async copy_clip(a) {
    const { p, seq, c, video } = await clipCtx(a);
    const ed = ppro.SequenceEditor.getEditor(seq);
    const from = parseTrack(String(a.clip).split(':')[0]);
    const to = a.track ? parseTrack(a.track) : from;
    if (to.video !== video) throw new Error('A clip can only go to a track of the same kind (V to V, A to A)');
    await trackOf(seq, to);
    const start = (await c.getStartTime()).seconds;
    const newStart = a.at !== undefined && a.at !== null ? (await TF(seq, a.at)).seconds : start;
    const len = (await c.getEndTime()).seconds - start;
    if (a.move && to.index === from.index && (newStart === start || (a.insert && newStart > start && newStart < start + len))) throw new Error('That move lands on the original clip; pick a time outside it or another track');
    const offset = S(newStart - start);
    const before = await clipKeys(seq);
    const clone = () => ed.createCloneTrackItemAction(c, offset, video ? to.index - from.index : 0, video ? 0 : to.index - from.index, true, !!a.insert);
    if (a.move) withSelection([c], (sel) => commit(p, 'move clip', () => [clone(), ed.createRemoveItemsAction(sel, false, C.MediaType.ANY, false)]));
    else commit(p, 'copy clip', () => [clone()]);
    return { from: a.clip, moved: !!a.move, new_clips: await newClipRefs(seq, before) };
  },

  async get_selection({ sequence: n }) {
    const p = await project();
    const seq = await sequence(p, n);
    const sel = await seq.getSelection();
    const refs = [];
    for (const it of (await sel.getTrackItems()).slice(0, 500)) refs.push((await refOf(seq, it)) || '(unknown)');
    return { sequence: seq.name, selected: refs };
  },

  async detect_scene_edits(a) {
    need(ppro.SequenceUtils, 'performSceneEditDetectionOnSelection', 'Scene edit detection');
    const p = await project();
    const seq = await sequence(p, a.sequence);
    const items = [];
    for (const r of a.clips) items.push(await clipAt(seq, r));
    const key = { cuts: 'APPLYCUT', markers: 'CREATEMARKER', subclips: 'CREATESUBCLIP' }[a.mode || 'markers'];
    // 26.3 lacks SequenceUtils.SEQUENCE_OPERATION_*; Constants.SequenceOperation carries the same values.
    const op = ppro.SequenceUtils[`SEQUENCE_OPERATION_${key}`] ?? (K.SequenceOperation || {})[key];
    if (op === undefined || op === null) throw new Error(`Scene edit detection's ${a.mode || 'markers'} option is not available in this Premiere version (${uxp.host.version})`);
    // "markers" mode marks the clips' source items, not the sequence, so count those to show what happened.
    const clipMarkers = async () => {
      const n = [];
      for (const c of items) { try { n.push((await ppro.Markers.getMarkers(ppro.ClipProjectItem.cast(await c.getProjectItem()))).getMarkers().length); } catch { n.push(null); } }
      return n;
    };
    const before = await clipKeys(seq), marks = await clipMarkers();
    // Detection is async, so it can't run inside the selection callback: select the clips in the timeline and use that selection.
    if (!withSelection(items, (sel) => seq.setSelection(sel))) throw new Error('Premiere would not select those clips');
    const ok = await ppro.SequenceUtils.performSceneEditDetectionOnSelection(op, await seq.getSelection());
    if (!ok) throw new Error('Premiere did not run scene edit detection');
    const after = await clipMarkers();
    const added = after.map((n, i) => (n === null || marks[i] === null ? null : n - marks[i]));
    const cuts = await newClipRefs(seq, before);
    // Seen on 26.3.2: Premiere analyses (~30 s) and reports success but changes nothing.
    const none = !cuts.length && !added.some((n) => n > 0);
    return { clips: a.clips, mode: a.mode || 'markers', operation: String(op), clip_markers_added: added, new_clips: cuts,
      note: none ? 'Premiere reported success but made no cuts or markers. Either it found no scene changes, or this Premiere version does not apply the result when a plugin asks; run Clip > Scene Edit Detection in Premiere to compare.' : 'Those clips are now selected in the timeline. Markers mode puts markers on the clips, not the sequence.' };
  },

  async edit_marker(a) {
    const p = await project();
    const seq = await sequence(p, a.sequence);
    const { markers, m } = await markerAt(seq, a.marker);
    const at = a.at !== undefined && a.at !== null ? T(a.at) : null;
    const dur = a.duration !== undefined && a.duration !== null ? T(a.duration) : null;
    const color = a.color ? markerColor(a.color) : null;
    commit(p, 'edit marker', () => [
      ...(a.name !== undefined ? [m.createSetNameAction(text(a.name, 200))] : []),
      ...(a.comment !== undefined ? [m.createSetCommentsAction(text(a.comment, 2000))] : []),
      ...(dur ? [m.createSetDurationAction(dur)] : []),
      ...(color !== null ? [m.createSetColorByIndexAction(color)] : []),
      ...(at ? [markers.createMoveMarkerAction(m, at)] : []),
    ]);
    return { marker: Number(a.marker), name: m.getName(), start: sec(m.getStart()) };
  },

  async remove_marker(a) {
    const p = await project();
    const seq = await sequence(p, a.sequence);
    const { markers, m } = await markerAt(seq, a.marker);
    const name = m.getName();
    commit(p, 'remove marker', () => [markers.createRemoveMarkerAction(m)]);
    return { removed: Number(a.marker), name };
  },

  async set_track(a) {
    const p = await project();
    const seq = await sequence(p, a.sequence);
    const t = parseTrack(a.track);
    const tr = await trackOf(seq, t);
    const acts = [];
    if (a.lock !== undefined) { need(tr, 'createSetLockedAction', 'Locking tracks'); acts.push(() => tr.createSetLockedAction(!!a.lock)); }
    if (a.target !== undefined) { need(tr, 'createSetTargetedAction', 'Targeting tracks'); acts.push(() => tr.createSetTargetedAction(!!a.target)); }
    if (a.name !== undefined) { need(tr, 'createSetNameAction', 'Renaming tracks'); acts.push(() => tr.createSetNameAction(text(a.name, 200))); }
    if (acts.length) commit(p, `track ${t.label}`, () => acts.map((f) => f()));
    if (a.mute !== undefined && !(await tr.setMute(!!a.mute))) throw new Error('Premiere did not change mute');
    return { track: t.label, muted: await tr.isMuted() };
  },

  async move_items(a) {
    const p = await project();
    const dest = await binAt(p, a.to_bin);
    const items = await itemsAt(p, a.items);
    const parents = [];
    for (const x of a.items) parents.push(await binAt(p, parentPath(x)));
    commit(p, 'move items', () => items.map((it, i) => parents[i].createMoveItemAction(it, dest)));
    return { moved: a.items, to: a.to_bin || '(top level)' };
  },

  async rename_item(a) {
    const p = await project();
    const it = await itemAt(p, a.item);
    const name = text(a.name, 200);
    const bin = binOf(it);
    commit(p, 'rename', () => [bin ? bin.createRenameBinAction(name) : (clipOf(it) || it).createSetNameAction(name)]);
    return { renamed: a.item, to: name };
  },

  async set_label(a) {
    const p = await project();
    const items = await itemsAt(p, a.items);
    const n = Number(a.label);
    if (!Number.isInteger(n) || n < 0 || n > 15) throw new Error("label must be 0-15 (Premiere's label colour number)");
    commit(p, 'set label', () => items.map((it) => it.createSetColorLabelAction(n)));
    return { items: a.items, label: n };
  },

  async delete_items(a) {
    const p = await project();
    const items = await itemsAt(p, a.items);
    const parents = [];
    for (const x of a.items) parents.push(await binAt(p, parentPath(x)));
    commit(p, 'delete items', () => items.map((it, i) => parents[i].createRemoveItemAction(it)));
    return { removed_from_project: a.items, note: 'Files on disk are untouched; Edit > Undo in Premiere brings them back' };
  },

  async item_info(a) {
    const p = await project();
    const it = await itemAt(p, a.item);
    const kind = await kindOf(it);
    const out = { item: a.item, type: kind };
    const tryGet = async (k, f) => { try { out[k] = await f(); } catch {} };
    await tryGet('label', () => it.getColorLabelIndex());
    const c = kind === 'clip' || kind === 'sequence' ? clipOf(it) : null;
    if (c) {
      await tryGet('media_path', () => c.getMediaFilePath());
      await tryGet('offline', () => c.isOffline());
      await tryGet('has_proxy', () => c.hasProxy());
      await tryGet('has_transcript', () => ppro.Transcript.hasTranscript(c));
      await tryGet('frame_size', () => { const r = c.getVideoFrameRect(); return r ? [r.width, r.height] : null; });
      await tryGet('in', async () => inOut(await c.getInPoint(C.MediaType.VIDEO)));
      await tryGet('out', async () => inOut(await c.getOutPoint(C.MediaType.VIDEO)));
    }
    await tryGet('metadata', async () => String(await ppro.Metadata.getProjectMetadata(it)).slice(0, 8000));
    return out;
  },

  async create_subclip(a) {
    const p = await project();
    const c = clipItem(await itemAt(p, a.item), a.item);
    const name = text(a.name, 200);
    const st = T(a.start);
    const en = T(a.end);
    commit(p, 'create subclip', () => [c.createSubClipAction(name, st, en, false, { takeVideo: a.video !== false, takeAudio: a.audio !== false })]);
    return { subclip: name, of: a.item };
  },

  async relink_media(a) {
    const p = await project();
    const c = clipItem(await itemAt(p, a.item), a.item);
    if (!(await c.canChangeMediaPath())) throw new Error(`Premiere cannot relink "${a.item}"`);
    const old = await c.getMediaFilePath();
    if (!(await c.changeMediaFilePath(text(a.path, 1000)))) throw new Error('Premiere refused the new file');
    return { item: a.item, old_path: old, new_path: a.path, note: 'Edit > Undo does not reverse this; relink to old_path to go back' };
  },

  async create_matte(a) {
    const adj = a.kind === 'adjustment';
    need(ppro.ProjectActions, adj ? 'createAdjustmentLayerProjectItemAction' : 'createColorMatteProjectItemAction', adj ? 'Creating adjustment layers' : 'Creating colour mattes');
    const p = await project();
    const opts = {};
    if (a.width) opts.width = Math.round(Number(a.width));
    if (a.height) opts.height = Math.round(Number(a.height));
    if (adj) {
      commit(p, 'adjustment layer', () => [ppro.ProjectActions.createAdjustmentLayerProjectItemAction(p, undefined, opts)]);
      return { created: 'Adjustment Layer' };
    }
    const col = toParamValue(a.color || { red: 0, green: 0, blue: 0 });
    if (a.name) opts.name = text(a.name, 200);
    commit(p, 'color matte', () => [ppro.ProjectActions.createColorMatteProjectItemAction(p, col, undefined, opts)]);
    return { created: opts.name || 'Color Matte' };
  },

  async get_sequence_settings({ sequence: n }) {
    const p = await project();
    const seq = await sequence(p, n);
    const s = await seq.getSettings();
    const out = { sequence: seq.name };
    const tryGet = async (k, f) => { try { out[k] = await f(); } catch {} };
    await tryGet('frame_size', async () => { const r = await s.getVideoFrameRect(); return [r.width, r.height]; });
    await tryGet('fps', () => Math.round((TICKS_PER_SECOND / s.getVideoFrameRate().ticksPerFrame) * 1000) / 1000);
    await tryGet('pixel_aspect', () => s.getVideoPixelAspectRatio());
    await tryGet('audio_sample_rate', async () => Math.round(TICKS_PER_SECOND / (await s.getAudioSampleRate()).ticksPerFrame));
    await tryGet('editing_mode', () => s.getEditingMode());
    return out;
  },

  async create_subsequence(a) {
    const p = await project();
    const seq = await sequence(p, a.sequence);
    const sub = await seq.createSubsequence(!!a.ignore_targeting);
    if (!sub) throw new Error('Premiere did not create a subsequence (set In/Out first)');
    return { created: sub.name, from: seq.name };
  },

  async set_work_area(a) {
    if (!(Number(a.out) > Number(a.in))) throw new Error('out must be after in');
    const p = await project();
    const seq = await sequence(p, a.sequence);
    need(ppro.WorkAreaUtils, 'setWorkAreaInOutPoints', 'Setting the work area');
    if (!ppro.WorkAreaUtils.setWorkAreaInOutPoints(seq, T(a.in), T(a.out))) throw new Error('Premiere did not set the work area');
    return { in: Number(a.in), out: Number(a.out) };
  },

  async transcribe(a) {
    need(ppro.Transcript, 'transcribeClipProjectItem', 'Speech-to-text');
    const p = await project();
    const c = clipItem(await itemAt(p, a.item), a.item);
    const ok = await ppro.Transcript.transcribeClipProjectItem(c, a.language ? { language: text(a.language, 20) } : undefined);
    if (!ok) throw new Error('Premiere did not start transcription (is the language pack installed?)');
    return { item: a.item, started: true, note: 'Read it with get_transcript when Premiere finishes' };
  },

  async get_transcript(a) {
    need(ppro.Transcript, 'exportToJSON', 'Reading transcripts');
    const p = await project();
    const c = clipItem(await itemAt(p, a.item), a.item);
    if (typeof ppro.Transcript.hasTranscript === 'function' && !ppro.Transcript.hasTranscript(c)) throw new Error(`"${a.item}" has no transcript yet; run transcribe first`);
    const json = String(await ppro.Transcript.exportToJSON(c));
    return { item: a.item, transcript_json: json.slice(0, 4e6), truncated: json.length > 4e6 };
  },

  async export_interchange(a) {
    need(ppro.ProjectConverter, 'exportAsFinalCutProXML', 'Interchange export');
    const p = await project();
    const seq = await sequence(p, a.sequence);
    const out = text(a.output_path, 1000);
    const pc = ppro.ProjectConverter;
    const ok = a.format === 'aaf' ? await pc.exportAAF(seq, out) : a.format === 'otio' ? await pc.exportAsOpenTimelineIO(seq, out, true) : await pc.exportAsFinalCutProXML(seq, out, true);
    if (!ok) throw new Error('Premiere reported that the export failed');
    return { exported: seq.name, format: a.format, to: out };
  },

  async add_mogrt(a) {
    const p = await project();
    const seq = await sequence(p, a.sequence);
    const ed = ppro.SequenceEditor.getEditor(seq);
    need(ed, 'insertMogrtFromPath', 'Inserting motion graphics templates');
    const v = parseTrack(a.video_track || 'V2');
    const au = parseTrack(a.audio_track || 'A1');
    const before = await clipKeys(seq);
    let items;
    p.lockedAccess(() => { items = ed.insertMogrtFromPath(text(a.path, 1000), T(a.at), v.index, au.index); });
    items = Array.from((await items) || []);
    if (!items.length) throw new Error('Premiere did not insert the template');
    const vid = items.find((x) => typeof x.createAddVideoTransitionAction === 'function') || items[0];
    const clips = await newClipRefs(seq, before);
    if (a.duration) commit(p, 'graphic length', () => [vid.createSetEndAction(T(Number(a.at) + Number(a.duration)))]);
    if (a.text === undefined) return { inserted: a.path, clips };
    let tp = await findTextParam(vid);
    if (!tp.prm) {
      // The returned item is not proof of placement; read the new clip back from its track and try once more.
      await sleep(300);
      const vref = clips.find((r) => r.startsWith(`${v.label}:`));
      if (vref) tp = await findTextParam(await clipAt(seq, vref));
    }
    // 26.3 returns no value for title text and has no MogrtText, so the text can't be changed from a plugin there.
    if (!tp.prm) return { inserted: a.path, clips, text_set: false, note: `Premiere ${uxp.host.version} does not let plugins change title text, so the title shows its template text. Double-click it in the Program Monitor to type "${String(a.text).slice(0, 80)}".` };
    const val = tp.set(text(a.text, 2000));
    commit(p, 'set graphic text', () => [tp.prm.createSetValueAction(tp.prm.createKeyframe(val), true)]);
    return { inserted: a.path, clips, text_set: true };
  },
});

async function run(cmd) {
  if (!Object.prototype.hasOwnProperty.call(OPS, cmd.op)) return { id: cmd.id, ok: false, error: `Unknown operation ${cmd.op}` };
  try {
    const result = await OPS[cmd.op](cmd.args || {});
    logLine(`ok   ${cmd.op}`);
    return { id: cmd.id, ok: true, result };
  } catch (e) {
    const msg = String((e && e.message) || e);
    logLine(`fail ${cmd.op}: ${msg}`);
    return { id: cmd.id, ok: false, error: msg };
  }
}

let lastError = '';
async function loop() {
  console.log('[sequence-relay] polling ' + BASE);
  const headers = { 'x-bridge-token': token };
  for (;;) {
    try {
      const r = await fetch(`${BASE}/next`, { headers });
      if (r.status === 401) {
        setStatus('Token mismatch: run setup again and reinstall this plugin', false);
        await sleep(10000);
        continue;
      }
      if (r.status === 204) {
        if (lastError) console.log('[sequence-relay] connected');
        lastError = '';
        setStatus('Connected to the MCP server', true);
        continue;
      }
      if (r.status !== 200) {
        setStatus(`Server answered ${r.status}`, false);
        await sleep(3000);
        continue;
      }
      const cmd = await r.json();
      // Only the real MCP server knows serverToken; anything else squatting the port is ignored.
      if (!serverToken || cmd.server !== serverToken) {
        if (lastError !== 'impostor') console.error('[sequence-relay] a reply without the server secret was ignored');
        lastError = 'impostor';
        setStatus('Something else is answering on the relay port; ignoring it', false);
        await sleep(3000);
        continue;
      }
      setStatus('Connected to the MCP server', true);
      const out = await run(cmd);
      await fetch(`${BASE}/result`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(out) });
    } catch (e) {
      // Log each new error once so it shows in Premiere's UXP log (Logs\UXPLogs_*.log).
      const why = String((e && e.message) || e);
      if (why !== lastError) console.error(`[sequence-relay] ${BASE} unreachable: ${why}`);
      lastError = why;
      setStatus('Waiting for the MCP server (it starts when an assistant uses a Premiere tool)', false);
      await sleep(3000);
    }
  }
}
loop();
