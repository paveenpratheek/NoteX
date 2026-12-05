/* A canvas's shared document (t-1bfef06b2f): for a canvas switched on for
 * it, a Yjs document beside its fabric.json holding
 *
 *   meta              the canvas's own settings (colour, camera, id...)
 *   items             every item by its id: its collection and its fields,
 *                     a note's or a text's words as shared text
 *   order:<collection> each collection's order, by id
 *
 * kept in SQLite in NoteX's data folder (t-2c4dabfb2b), every change an
 * operation naming who made it. fabric.json stays the file every program
 * reads.
 *
 * The bridge (t-427282b7c6) turns changes into operations when NoteX writes
 * an agent script (Writer.onWrote) or when fabric.json changes on disk
 * without a synced CanvasX; a synced CanvasX swaps direct Yjs operations
 * through sync() (Step 6).
 *
 * Yjs loads only when a canvas is switched on (t-d42551d844).
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const COLLECTIONS = ['areas', 'drawings', 'files', 'links', 'totems', 'tables'];
// The words in an item that merge character by character.
const WORDS = { areas: ['textContent'], drawings: ['text'] };
const SNAPSHOT_EVERY = 200;
// A CanvasX with the hook counts as having the canvas open while it called within this (t-bc12a4727c).
export const LIVE_MS = 15_000;

export class SharedError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

let Y = null;
export async function loadYjs() {
  if (Y) return Y;
  try { Y = await import('yjs'); } catch (_) {
    throw new SharedError('no-yjs', "A shared document needs NoteX's npm packages - run npm install in NoteX's folder, then switch it on again.");
  }
  return Y;
}

/* ---------------------------------------------------------- the document */

// Values compared whatever order their keys came in.
const stable = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
const same = (a, b) => stable(a) === stable(b);
const plain = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/* Words set by their differing middle: a common start and end are kept,
 * so two edits at the two ends of one note both survive a merge. */
function setWords(text, next) {
  const now = text.toString();
  if (now === next) return 0;
  let start = 0;
  while (start < now.length && start < next.length && now[start] === next[start]) start++;
  let end = 0;
  while (end < now.length - start && end < next.length - start && now[now.length - 1 - end] === next[next.length - 1 - end]) end++;
  const cut = now.length - start - end;
  if (cut) text.delete(start, cut);
  const put = next.slice(start, next.length - end);
  if (put) text.insert(start, put);
  return 1;
}

/* An order list brought to the wanted ids: gone ones out, new ones in, a
 * moved one taken out and put back where it now stands. */
function setOrder(list, want) {
  const keep = new Set(want);
  let changes = 0;
  for (let i = list.length - 1; i >= 0; i--) if (!keep.has(list.get(i))) { list.delete(i, 1); changes++; }
  for (let i = 0; i < want.length; i++) {
    if (list.get(i) === want[i]) continue;
    const at = list.toArray().indexOf(want[i], i);
    if (at >= 0) list.delete(at, 1);
    list.insert(i, [want[i]]);
    changes++;
  }
  while (list.length > want.length) { list.delete(want.length, 1); changes++; }
  return changes;
}

/* The canvas as it now stands made the document's: only what differs
 * becomes an operation, under the origin given. The number of changes. */
export function applyState(YLib, doc, state, origin = null) {
  let changes = 0;
  doc.transact(() => {
    const meta = doc.getMap('meta');
    for (const [k, v] of Object.entries(state)) {
      if (COLLECTIONS.includes(k)) continue;
      if (!meta.has(k) || !same(meta.get(k), v)) { meta.set(k, plain(v)); changes++; }
    }
    for (const k of [...meta.keys()]) if (!(k in state)) { meta.delete(k); changes++; }
    const items = doc.getMap('items');
    for (const c of COLLECTIONS) {
      const list = Array.isArray(state[c]) ? state[c].filter((x) => x && x.id != null) : [];
      const ids = list.map((x) => String(x.id));
      const words = WORDS[c] || [];
      for (const item of list) {
        const id = String(item.id);
        let m = items.get(id);
        if (!m) {
          m = new YLib.Map();
          items.set(id, m);
          m.set('_c', c);
          for (const [k, v] of Object.entries(item)) m.set(k, words.includes(k) && typeof v === 'string' ? new YLib.Text(v) : plain(v));
          changes++;
          continue;
        }
        if (m.get('_c') !== c) { m.set('_c', c); changes++; }
        for (const [k, v] of Object.entries(item)) {
          const cur = m.get(k);
          if (words.includes(k) && typeof v === 'string') {
            if (cur instanceof YLib.Text) changes += setWords(cur, v);
            else { m.set(k, new YLib.Text(v)); changes++; }
          } else if (!m.has(k) || cur instanceof YLib.Text || !same(cur, v)) { m.set(k, plain(v)); changes++; }
        }
        for (const k of [...m.keys()]) if (k !== '_c' && !(k in item)) { m.delete(k); changes++; }
      }
      const keep = new Set(ids);
      for (const [id, m] of [...items.entries()]) if (m.get('_c') === c && !keep.has(id)) { items.delete(id); changes++; }
      changes += setOrder(doc.getArray(`order:${c}`), ids);
    }
  }, origin);
  return changes;
}

/* The canvas the document holds, as fabric.json carries it. */
export function stateFromDoc(doc) {
  const out = { ...doc.getMap('meta').toJSON() };
  const items = doc.getMap('items');
  for (const c of COLLECTIONS) {
    const seen = new Set();
    const ids = [];
    for (const id of doc.getArray(`order:${c}`).toArray()) {
      const m = items.get(id);
      if (!seen.has(id) && m && m.get('_c') === c) { seen.add(id); ids.push(id); }
    }
    // An item whose place in the order was lost in a merge still shows, last.
    for (const [id, m] of items.entries()) if (m.get('_c') === c && !seen.has(id)) { seen.add(id); ids.push(id); }
    out[c] = ids.map((id) => { const { _c, ...rest } = items.get(id).toJSON(); return rest; });
  }
  return out;
}

/* ------------------------------------------------------------- keeping */

const stateOf = (root) => (root && root.data ? root.data : root);
const hash = (text) => crypto.createHash('sha256').update(text).digest('hex');

function decodeB64(text, field) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) {
    throw new SharedError('bad-sync', `Invalid base64 in ${field}.`);
  }
  return new Uint8Array(Buffer.from(text, 'base64'));
}

/* The shared documents of the canvases switched on for one, kept in
 * <data>/shared.db: each operation with its time and who made it, and now
 * and then the whole document, so it opens quickly. */
export class SharedDocs {
  constructor({ dataDir, config, saveConfig = () => {}, canvasDir = null, log = () => {}, now = Date.now }) {
    Object.assign(this, { dataDir, config, saveConfig, canvasDir, log, now });
    this.docs = new Map();
    this.seen = new Map(); // canvas -> hash of the fabric.json last recorded
    this.fileBase = new Map(); // canvas -> the version fabric.json was last written or recorded at (t-48a09ffebe)
    this.touched = new Map(); // canvas -> when a CanvasX with the hook last called
    this.mayWrite = () => true; // whether NoteX may write the canvas's file now, given by the server
    this.database = null;
  }

  /* The document's version: the number of its last operation, 0 for none. */
  version(canvas) {
    const r = this.db().prepare('select max(id) v from ops where canvas = ?').get(canvas);
    return Number((r && r.v) || 0);
  }

  /* The document as it stood at a version, rebuilt from SQLite. */
  docAt(canvas, upto) {
    const db = this.db();
    const doc = new Y.Doc();
    const snap = db.prepare('select snapshot, upto from docs where canvas = ?').get(canvas);
    const from = snap && snap.upto <= upto ? snap.upto : 0;
    if (from) Y.applyUpdate(doc, new Uint8Array(snap.snapshot), 'load');
    for (const row of db.prepare('select op from ops where canvas = ? and id > ? and id <= ? order by id').all(canvas, from, upto)) Y.applyUpdate(doc, new Uint8Array(row.op), 'load');
    return doc;
  }

  /* A change made on a version merged in (t-48a09ffebe): the document is
   * rebuilt at that version, the change made there, and only its own
   * operations go into the document - so what reached the document since
   * stays. At the version now, it is simply recorded. */
  merge(canvas, state, base, who) {
    const doc = this.doc(canvas);
    const now = this.version(canvas);
    if (base == null || Number(base) >= now) return applyState(Y, doc, state, who);
    const then = this.docAt(canvas, Number(base));
    const before = Y.encodeStateVector(then);
    const n = applyState(Y, then, state, who);
    if (n) Y.applyUpdate(doc, Y.encodeStateAsUpdate(then, before), who);
    then.destroy();
    return n;
  }

  /* fabric.json written from the document, as every program reads it. */
  writeFile(canvas) {
    if (!this.canvasDir) return false;
    const file = path.join(this.canvasDir(canvas), 'fabric.json');
    const text = JSON.stringify(stateFromDoc(this.doc(canvas)));
    let was = null;
    try { was = fs.readFileSync(file, 'utf8'); } catch (_) { /* none yet */ }
    if (was !== text) {
      const tmp = `${file}.notex-tmp`;
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, file);
    }
    this.seen.set(canvas, hash(text));
    this.fileBase.set(canvas, this.version(canvas));
    return was !== text;
  }

  /* A CanvasX with the hook called about this canvas. */
  touch(canvas) { this.touched.set(canvas, this.now()); }
  live(canvas) { return this.on(canvas) && this.now() - (this.touched.get(canvas) || 0) < LIVE_MS; }

  /* Ensure conversion (when enabled), load Yjs, mark CanvasX live and catch up
   * from any disk change before returning whether the canvas is shared. */
  async _prepare(canvas) {
    if (!this.on(canvas) && this.config.sharedConvert && this.canvasDir) {
      const file = path.join(this.canvasDir(canvas), 'fabric.json');
      if (fs.existsSync(file)) {
        const dir = path.join(this.dataDir, 'scripts', 'backups', canvas);
        fs.mkdirSync(dir, { recursive: true });
        fs.copyFileSync(file, path.join(dir, `${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}-before-shared.json`));
        await this.set(canvas, true);
      }
    }
    if (!this.on(canvas)) return false;
    await loadYjs();
    this.touch(canvas);
    this.recordFile(canvas, 'CanvasX');
    return true;
  }

  /* What a hooked CanvasX asks when checking status: whether the canvas has a
   * shared document and its version (t-d1b0bd809d). */
  async status(canvas) {
    if (!(await this._prepare(canvas))) return { on: false };
    return { on: true, base: this.version(canvas) };
  }

  /* Direct Yjs sync with CanvasX (Step 6): apply any Yjs update CanvasX sent,
   * keep fabric.json in step on disk, and return the server's version, state
   * vector, and any operations CanvasX has not seen since `base`. */
  async sync(canvas, { sv = null, update = null, base = null } = {}) {
    if (!(await this._prepare(canvas))) {
      if (update) throw new SharedError('not-shared', `${canvas} has no shared document - CanvasX saves it itself.`);
      return { on: false };
    }
    const doc = this.doc(canvas);
    const before = this.version(canvas);
    if (update) {
      const bytes = decodeB64(update, 'update');
      if (bytes.byteLength) {
        try { Y.applyUpdate(doc, bytes, 'CanvasX'); } catch (_) { throw new SharedError('bad-sync', 'Malformed Yjs update.'); }
        this.writeFile(canvas);
      }
    }
    try {
      const clientSv = sv ? decodeB64(sv, 'sv') : null;
      const upToDate = base != null && Number(base) >= before;
      let outUpdate = null;
      if (!upToDate) {
        const diff = clientSv ? Y.encodeStateAsUpdate(doc, clientSv) : Y.encodeStateAsUpdate(doc);
        // An empty Yjs diff against a client state vector is 2 bytes ([0, 0]).
        if (!clientSv || diff.byteLength > 2) outUpdate = Buffer.from(diff).toString('base64');
      }
      return { on: true, base: this.version(canvas), sv: Buffer.from(Y.encodeStateVector(doc)).toString('base64'), update: outUpdate };
    } catch (e) {
      if (e instanceof SharedError) throw e;
      throw new SharedError('bad-sync', 'Malformed Yjs state vector.');
    }
  }

  on(canvas) { return Boolean(this.config.shared && this.config.shared[canvas] && this.config.shared[canvas].on); }
  canvases() { return Object.entries(this.config.shared || {}).filter(([, v]) => v && v.on).map(([k]) => k); }

  /* Yjs, when any canvas is switched on. */
  async init() { if (this.canvases().length) await loadYjs(); }

  db() {
    if (this.database) return this.database;
    fs.mkdirSync(this.dataDir, { recursive: true });
    const db = new DatabaseSync(path.join(this.dataDir, 'shared.db'));
    db.exec(`pragma journal_mode = wal; pragma busy_timeout = 5000;
      create table if not exists ops (id integer primary key, canvas text not null, at text not null, origin text, op blob not null);
      create index if not exists ops_canvas on ops (canvas, id);
      create table if not exists docs (canvas text primary key, snapshot blob not null, upto integer not null);`);
    this.database = db;
    return db;
  }

  /* The canvas's document, opened from its snapshot and the operations since. */
  doc(canvas) {
    if (this.docs.has(canvas)) return this.docs.get(canvas);
    if (!Y) throw new SharedError('no-yjs', 'Yjs is not loaded - switch the shared document on through NoteX.');
    const db = this.db();
    const doc = new Y.Doc();
    const snap = db.prepare('select snapshot, upto from docs where canvas = ?').get(canvas);
    if (snap) Y.applyUpdate(doc, new Uint8Array(snap.snapshot), 'load');
    for (const row of db.prepare('select op from ops where canvas = ? and id > ? order by id').all(canvas, snap ? snap.upto : 0)) Y.applyUpdate(doc, new Uint8Array(row.op), 'load');
    const add = db.prepare('insert into ops (canvas, at, origin, op) values (?, ?, ?, ?)');
    let since = 0;
    doc.on('update', (op, origin) => {
      if (origin === 'load') return;
      const r = add.run(canvas, new Date(this.now()).toISOString(), origin == null ? null : String(origin), op);
      if (++since >= SNAPSHOT_EVERY) {
        since = 0;
        db.prepare('insert into docs (canvas, snapshot, upto) values (?, ?, ?) on conflict (canvas) do update set snapshot = excluded.snapshot, upto = excluded.upto')
          .run(canvas, Y.encodeStateAsUpdate(doc), Number(r.lastInsertRowid));
      }
    });
    this.docs.set(canvas, doc);
    return doc;
  }

  /* The canvas as it now stands, recorded as operations by who. */
  record(canvas, state, who) {
    if (!this.on(canvas) || !Y) return 0;
    return applyState(Y, this.doc(canvas), state, who);
  }

  /* fabric.json as it is on disk, recorded if it changed since last time. */
  recordFile(canvas, who) {
    if (!this.canvasDir) return 0;
    let text;
    try { text = fs.readFileSync(path.join(this.canvasDir(canvas), 'fabric.json'), 'utf8'); } catch (_) { return 0; }
    const h = hash(text);
    if (this.seen.get(canvas) === h) return 0;
    let root;
    try { root = JSON.parse(text); } catch (_) { return 0; } // caught half-written: next time
    this.seen.set(canvas, h);
    if (!this.on(canvas) || !Y) return 0;
    // Against the version the file was last written or recorded at, so a file
    // that missed changes since does not take them back (t-48a09ffebe).
    const state = stateOf(root);
    const n = this.merge(canvas, state, this.fileBase.has(canvas) ? this.fileBase.get(canvas) : null, who);
    this.fileBase.set(canvas, this.version(canvas));
    // The file missed changes the document has: written again, when NoteX may.
    if (!same(stateFromDoc(this.doc(canvas)), state) && this.mayWrite(canvas)) this.writeFile(canvas);
    return n;
  }

  /* After a NoteX write: what it wrote, as its owner. */
  wrote(canvas, owner) { if (this.on(canvas)) this.recordFile(canvas, owner || 'NoteX'); }

  /* Every few seconds: a canvas that changed on disk with no NoteX write
   * was changed by CanvasX. */
  poll() {
    let n = 0;
    for (const c of this.canvases()) { try { n += this.recordFile(c, 'CanvasX'); } catch (e) { this.log(`Recording ${c}'s shared document failed: ${e.message}`); } }
    return n;
  }

  /* Switched on: the canvas as it stands becomes the document's (or is
   * recorded on the one kept from before); off, nothing more is recorded
   * and what was kept stays. */
  async set(canvas, on) {
    const all = (this.config.shared = this.config.shared || {});
    if (!on) {
      if (all[canvas] && all[canvas].on) { all[canvas] = { ...all[canvas], on: false, off: new Date(this.now()).toISOString() }; this.saveConfig(); }
      return this.report(canvas);
    }
    await loadYjs();
    if (!(all[canvas] && all[canvas].on)) { all[canvas] = { on: true, since: new Date(this.now()).toISOString() }; this.saveConfig(); }
    this.seen.delete(canvas);
    this.recordFile(canvas, 'NoteX');
    return this.report(canvas);
  }

  report(canvas) {
    const c = (this.config.shared && this.config.shared[canvas]) || {};
    let ops = 0, last = null;
    if (this.database || fs.existsSync(path.join(this.dataDir, 'shared.db'))) {
      const db = this.db();
      ops = db.prepare('select count(*) n from ops where canvas = ?').get(canvas).n;
      const l = db.prepare('select at, origin from ops where canvas = ? order by id desc limit 1').get(canvas);
      if (l) last = { at: l.at, who: l.origin };
    }
    return { on: Boolean(c.on), since: c.since || null, off: c.off || null, ops, last };
  }

  /* The newest operations: when and who, never their bytes. */
  log10(canvas, limit = 20) {
    return this.db().prepare('select id, at, origin, length(op) bytes from ops where canvas = ? order by id desc limit ?').all(canvas, limit)
      .map((r) => ({ id: r.id, at: r.at, who: r.origin, bytes: r.bytes }));
  }

  state(canvas) { return stateFromDoc(this.doc(canvas)); }

  close() { if (this.database) { this.database.close(); this.database = null; } this.docs.clear(); }
}
