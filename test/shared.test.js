/* A canvas's shared document and the bridge (t-1bfef06b2f, t-427282b7c6,
 * t-d42551d844): the canvas into Yjs and back, only what differs as
 * operations, two copies merging, and NoteX's writes and CanvasX's saves
 * kept in SQLite under who made them. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as Y from 'yjs';
import { applyState, stateFromDoc, SharedDocs, loadYjs } from '../engine/lib/shared.js';
import { Writer } from '../engine/lib/writer.js';
import { startServer } from '../engine/lib/server.js';

const canvas = () => ({
  canvasId: 'cv-0123456789ab', fabricColor: '#202020', camera: { x: 0, y: 0, zoom: 1 },
  areas: [
    { id: 'a1', name: 'Todo', x: 0, y: 0, width: 300, height: 120, textContent: '- [ ] one\n- [ ] two' },
    { id: 'a2', name: 'Box', x: 400, y: 0, width: 300, height: 200 },
  ],
  drawings: [{ id: 'd1', type: 'text', text: 'hello', x: 10, y: 300, areaId: 'a2' }],
  files: [], links: [], totems: [{ id: 't1', name: 'Plan', x: 0, y: -100 }], tables: [],
});
const sorted = (v) => JSON.parse(JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x)));
const copy = (doc) => { const d = new Y.Doc(); Y.applyUpdate(d, Y.encodeStateAsUpdate(doc)); return d; };

test('a canvas goes into the document and comes back the same; the same canvas again is no operation', () => {
  const doc = new Y.Doc();
  assert.ok(applyState(Y, doc, canvas(), 'import') > 0);
  assert.deepEqual(sorted(stateFromDoc(doc)), sorted(canvas()));
  assert.equal(applyState(Y, doc, canvas(), 'again'), 0);
  // A key order of its own changes nothing either.
  const reordered = Object.fromEntries(Object.entries(canvas()).reverse());
  assert.equal(applyState(Y, doc, reordered, 'again'), 0);
});

test('only what changed becomes an operation: a move, a rename, an item added and one taken off, the order', () => {
  const doc = new Y.Doc();
  applyState(Y, doc, canvas(), 'import');
  const next = canvas();
  next.areas[1].x = 450;
  next.areas[1].name = 'Box 2';
  next.drawings.push({ id: 'd2', type: 'text', text: 'new', x: 0, y: 0 });
  next.totems = [];
  next.areas.reverse();
  const ops = [];
  doc.on('update', (u, origin) => ops.push(origin));
  assert.ok(applyState(Y, doc, next, 'agent') >= 5);
  assert.deepEqual(ops, ['agent'], 'one write, one operation, under who made it');
  assert.deepEqual(sorted(stateFromDoc(doc)), sorted(next));
});

test('two copies changed apart merge: words at both ends of a note, a move and a text, nothing lost', () => {
  const a = new Y.Doc();
  applyState(Y, a, canvas(), 'import');
  const b = copy(a);
  const mine = canvas(); mine.areas[0].textContent = '- [x] one\n- [ ] two'; mine.areas[0].x = 40;
  const theirs = canvas(); theirs.areas[0].textContent = '- [ ] one\n- [ ] two\n- [ ] three'; theirs.drawings[0].text = 'hello world';
  applyState(Y, a, mine, 'agent');
  applyState(Y, b, theirs, 'CanvasX');
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  const sa = stateFromDoc(a);
  assert.deepEqual(sorted(sa), sorted(stateFromDoc(b)), 'both copies end the same');
  assert.equal(sa.areas[0].textContent, '- [x] one\n- [ ] two\n- [ ] three');
  assert.equal(sa.areas[0].x, 40);
  assert.equal(sa.drawings[0].text, 'hello world');
});

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notex-shared-'));
  const ws = path.join(root, 'ws');
  const data = path.join(root, 'data');
  fs.mkdirSync(path.join(ws, 'Test'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'Test', 'fabric.json'), JSON.stringify(canvas()));
  const config = { workspace: ws };
  const writer = new Writer({ config, dataDir: data, log: () => {} });
  const make = () => new SharedDocs({ dataDir: data, config, canvasDir: (n) => path.join(ws, n) });
  const shared = make();
  // Wired as the server wires them (t-427282b7c6, t-bc12a4727c).
  writer.onWrote = (c, owner) => shared.wrote(c, owner);
  writer.beforeWrite = (c) => { if (shared.on(c)) shared.recordFile(c, 'CanvasX'); };
  writer.mayWriteOpen = (c) => shared.live(c);
  shared.mayWrite = (c) => !writer.blocked(path.join(ws, c), c);
  t.after(() => { shared.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, ws, data, config, writer, shared, make, file: path.join(ws, 'Test', 'fabric.json') };
}

test('switched on, NoteX\'s writes are kept as their owner\'s and CanvasX\'s saves as CanvasX\'s; opened again from SQLite it is the canvas', async (t) => {
  const { writer, shared, make, file } = setup(t);
  await loadYjs();
  assert.equal(shared.poll(), 0, 'nothing is recorded for a canvas not switched on');
  const on = await shared.set('Test', true);
  assert.equal(on.on, true);
  assert.equal(on.last.who, 'NoteX');
  const w = await writer.submit({ script: '<Canvas name="Test"><Totem name="Notes"><Area name="Ideas"><Note name="One">- [ ] first</Note></Area></Totem></Canvas>', owner: 'claude-test' });
  assert.equal(w.status, 'written', JSON.stringify(w.result));
  assert.equal(shared.report('Test').last.who, 'claude-test');
  assert.equal(shared.poll(), 0, 'NoteX\'s own write is not counted again as CanvasX\'s');
  // CanvasX saves: a note's words changed and a box moved.
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const st = saved.data || saved;
  st.areas.find((a) => a.id === 'a1').textContent = '- [x] one\n- [ ] two';
  st.areas.find((a) => a.id === 'a2').x = 999;
  fs.writeFileSync(file, JSON.stringify(saved));
  assert.ok(shared.poll() > 0);
  assert.deepEqual(shared.log10('Test').map((o) => o.who), ['CanvasX', 'claude-test', 'NoteX']);
  // Opened again from the database alone: the canvas as it is on disk.
  shared.close();
  const again = make();
  assert.deepEqual(sorted(again.state('Test')), sorted(st));
  // Off: nothing more is recorded, and what was kept stays.
  await again.set('Test', false);
  st.areas.find((a) => a.id === 'a2').x = 1;
  fs.writeFileSync(file, JSON.stringify(saved));
  assert.equal(again.poll(), 0);
  assert.equal(again.report('Test').ops, 3);
  again.close(); // before the folder goes: Windows will not delete an open database
});

test('the engine switches a canvas\'s shared document on, and tells who changed it when', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notex-shared-srv-'));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(path.join(ws, 'Test'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'Test', 'fabric.json'), JSON.stringify(canvas()));
  const s = await startServer({ dataDir: path.join(root, 'data'), port: 0, runtimeFile: path.join(root, 'plugin', 'runtime.json'), log: () => {}, signals: false });
  t.after(async () => { await s.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const call = (method, p, body) => fetch(s.url + p, { method, headers: { 'x-notex-token': s.token, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  await call('PUT', '/api/workspace', { path: ws });
  assert.equal((await call('PUT', '/api/fabrics/Test/shared', { on: 'yes' })).status, 400);
  const on = await (await call('PUT', '/api/fabrics/Test/shared', { on: true })).json();
  assert.equal(on.shared.on, true);
  const got = await (await call('GET', '/api/fabrics/Test/shared')).json();
  assert.equal(got.shared.ops, 1);
  assert.equal(got.ops[0].who, 'NoteX');
  assert.equal(typeof got.ops[0].bytes, 'number');
});

/* CanvasX direct Yjs sync (Step 6, t-48a09ffebe, t-bc12a4727c, t-d1b0bd809d). */
const lock = (ws, name) => fs.writeFileSync(path.join(ws, name, '.fabric_lock'), JSON.stringify({ timestamp: Date.now(), pid: 'tab' }));
const onDisk = (file) => { const r = JSON.parse(fs.readFileSync(file, 'utf8')); return r.data || r; };
const b64 = (u8) => Buffer.from(u8).toString('base64');
const u8FromB64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));

test('direct Yjs sync merges character typing, moves and an agent write without losing anything', async (t) => {
  const { ws, writer, shared, file } = setup(t);
  await shared.set('Test', true);
  // Two CanvasX tabs connect via Yjs sync.
  const tabA = new Y.Doc();
  const initA = await shared.sync('Test');
  Y.applyUpdate(tabA, u8FromB64(initA.update));
  const tabB = new Y.Doc();
  const initB = await shared.sync('Test');
  Y.applyUpdate(tabB, u8FromB64(initB.update));
  lock(ws, 'Test');

  // An agent writes while CanvasX tabs hold the canvas open.
  const w = await writer.submit({ script: '<Canvas name="Test"><Totem name="Agent"><Area name="Found"><Text>by the agent</Text></Area></Totem></Canvas>', owner: 'agent-a' });
  assert.equal(w.status, 'written', JSON.stringify(w.result));

  // Tab A types at the start of note a1 and moves a2 directly in its Y.Doc.
  const beforeA = Y.encodeStateVector(tabA);
  tabA.transact(() => {
    const tA = tabA.getMap('items').get('a1').get('textContent');
    tA.delete(3, 1);
    tA.insert(3, 'x');
    tabA.getMap('items').get('a2').set('x', 500);
  });
  // Tab B concurrently appends a line to the same note a1 and renames a2.
  const beforeB = Y.encodeStateVector(tabB);
  tabB.transact(() => {
    const tB = tabB.getMap('items').get('a1').get('textContent');
    tB.insert(tB.length, '\n- [ ] three');
    tabB.getMap('items').get('a2').set('name', 'Box B');
  });

  const rA = await shared.sync('Test', { base: initA.base, sv: b64(Y.encodeStateVector(tabA)), update: b64(Y.encodeStateAsUpdate(tabA, beforeA)) });
  if (rA.update) Y.applyUpdate(tabA, u8FromB64(rA.update));
  const rB = await shared.sync('Test', { base: initB.base, sv: b64(Y.encodeStateVector(tabB)), update: b64(Y.encodeStateAsUpdate(tabB, beforeB)) });
  if (rB.update) Y.applyUpdate(tabB, u8FromB64(rB.update));
  // Tab A catches up with Tab B's concurrent ops, then a pure delete from Tab B propagates too.
  const catchA = await shared.sync('Test', { base: rA.base, sv: b64(Y.encodeStateVector(tabA)) });
  assert.ok(catchA.update);
  Y.applyUpdate(tabA, u8FromB64(catchA.update));
  assert.equal((await shared.sync('Test', { base: catchA.base, sv: b64(Y.encodeStateVector(tabA)) })).update, null);

  const beforeDel = Y.encodeStateVector(tabB);
  tabB.transact(() => {
    tabB.getMap('items').delete('d1');
    const ord = tabB.getArray('order:drawings');
    ord.delete(0, ord.length);
  });
  const delB = await shared.sync('Test', { base: rB.base, sv: b64(Y.encodeStateVector(tabB)), update: b64(Y.encodeStateAsUpdate(tabB, beforeDel)) });
  assert.equal(delB.update, null);
  const catchDelA = await shared.sync('Test', { base: catchA.base, sv: b64(Y.encodeStateVector(tabA)) });
  assert.ok(catchDelA.update, 'pure delete must propagate even though state vector clocks did not grow');
  Y.applyUpdate(tabA, u8FromB64(catchDelA.update));

  const now = onDisk(file);
  assert.deepEqual(sorted(stateFromDoc(tabA)), sorted(now));
  assert.deepEqual(sorted(stateFromDoc(tabB)), sorted(now));
  assert.ok(!now.drawings.some((d) => d.id === 'd1'), 'deleted drawing d1 stays gone');
  assert.ok(now.drawings.some((d) => /by the agent/.test(d.text)), 'agent drawing stays');
  assert.equal(now.areas.find((a) => a.id === 'a1').textContent, '- [x] one\n- [ ] two\n- [ ] three');
  assert.equal(now.areas.find((a) => a.id === 'a2').x, 500);
  assert.equal(now.areas.find((a) => a.id === 'a2').name, 'Box B');
  assert.ok(now.totems.some((x) => x.name === 'Agent'));
});

test('NoteX waits for an open canvas unless a synced CanvasX has it; updates to an unshared canvas are refused', async (t) => {
  const { ws, writer, shared, config } = setup(t);
  await shared.set('Test', true);
  lock(ws, 'Test');
  shared.touched.clear();
  const waiting = await writer.submit({ script: '<Canvas name="Test"><Totem name="Later"><Area name="A"><Text>x</Text></Area></Totem></Canvas>', owner: 'agent-a' });
  assert.equal(waiting.status, 'waiting', 'open in a CanvasX without sync: it waits');
  shared.touch('Test');
  assert.ok(shared.live('Test'));
  assert.equal(writer.blocked(path.join(ws, 'Test'), 'Test'), false);
  config.shared.Test.on = false;
  assert.equal((await shared.sync('Test')).on, false);
  await assert.rejects(() => shared.sync('Test', { update: 'AQ==' }), /has no shared document/);
});

test('a file saved by a CanvasX without the hook is merged as CanvasX\'s, and what NoteX wrote before it stays', async (t) => {
  const { writer, shared, file } = setup(t);
  await shared.set('Test', true);
  assert.equal((await writer.submit({ script: '<Canvas name="Test"><Totem name="Agent"><Area name="Found"><Text>kept</Text></Area></Totem></Canvas>', owner: 'agent-a' })).status, 'written');
  const st = onDisk(file);
  st.areas.find((a) => a.id === 'a2').x = 555;
  fs.writeFileSync(file, JSON.stringify(st));
  assert.ok(shared.poll() > 0);
  const doc = shared.state('Test');
  assert.equal(doc.areas.find((a) => a.id === 'a2').x, 555);
  assert.ok(doc.totems.some((x) => x.name === 'Agent'));
  assert.equal(shared.log10('Test')[0].who, 'CanvasX');
});

test('through the link: CanvasX syncs Yjs operations directly; conversion backs the canvas up and switches it on', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notex-hook-'));
  const ws = path.join(root, 'ws');
  for (const n of ['Test', 'Mine']) { fs.mkdirSync(path.join(ws, n), { recursive: true }); fs.writeFileSync(path.join(ws, n, 'fabric.json'), JSON.stringify(canvas())); }
  const data = path.join(root, 'data');
  const s = await startServer({ dataDir: data, port: 0, runtimeFile: path.join(root, 'plugin', 'runtime.json'), log: () => {}, signals: false });
  t.after(async () => { await s.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const call = (method, p, body) => fetch(s.url + p, { method, headers: { 'x-notex-token': s.token, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  await call('PUT', '/api/workspace', { path: ws });
  const link = JSON.parse(fs.readFileSync(path.join(ws, '.notex', 'link.json'), 'utf8'));
  const viaLink = (method, p, body) => fetch(s.url + p, { method, headers: { 'x-notex-link': link.token, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  assert.deepEqual(await (await viaLink('GET', '/api/link/shared/Test')).json(), { name: 'Test', on: false });
  await call('PUT', '/api/fabrics/Test/shared', { on: true });
  const st = await (await viaLink('POST', '/api/link/shared/Test/sync', {})).json();
  assert.equal(st.on, true);
  const client = new Y.Doc();
  Y.applyUpdate(client, u8FromB64(st.update));
  const before = Y.encodeStateVector(client);
  client.getMap('items').get('a2').set('name', 'Box renamed');
  const synced = await (await viaLink('POST', '/api/link/shared/Test/sync', { base: st.base, sv: b64(Y.encodeStateVector(client)), update: b64(Y.encodeStateAsUpdate(client, before)) })).json();
  assert.equal(synced.update, null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ws, 'Test', 'fabric.json'), 'utf8')).areas[1].name, 'Box renamed', 'NoteX wrote the file');
  assert.equal((await viaLink('POST', '/api/link/shared/Test/sync', { sv: 'bad-base64!' })).status, 400);
  // Conversion: Mine gets its shared document when CanvasX next asks, backed up first.
  assert.equal((await call('PUT', '/api/shared', { convert: true })).status, 200);
  assert.equal((await (await viaLink('GET', '/api/link/shared/Mine')).json()).on, true);
  const backups = fs.readdirSync(path.join(data, 'scripts', 'backups', 'Mine'));
  assert.ok(backups.some((f) => f.endsWith('-before-shared.json')));
});

