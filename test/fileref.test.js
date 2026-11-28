/* One ref for every file on every canvas (t-1267d9303d): <canvasId>/<fileId>,
 * lasting file ids on agent canvases (t-4fd88c0507), and the canvas id an
 * agent canvas gets from NoteX (t-865315659d). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writer } from '../engine/lib/writer.js';
import { Bronze } from '../engine/lib/bronze.js';
import { AgentCanvases } from '../engine/lib/agentcanvas.js';
import { readFabric } from '../engine/lib/fabric.js';
import { readOut } from '../engine/lib/readout.js';
import { CANVAS_ID, fileIds, withFileRefs, resolveRef, RefError } from '../engine/lib/fileref.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24)]);
const empty = () => JSON.stringify({ drawings: [], areas: [], files: [], links: [], totems: [], tables: [], fabricColor: '#202020' });

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notex-ref-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, 'ws'), data = path.join(root, 'data'), files = path.join(root, 'files');
  for (const name of ['Board', 'Mine']) {
    fs.mkdirSync(path.join(ws, name), { recursive: true });
    fs.writeFileSync(path.join(ws, name, 'fabric.json'), empty());
  }
  fs.writeFileSync(path.join(ws, 'Board', 'agent.json'), '{}');
  fs.mkdirSync(files);
  for (const n of ['main.png', 'code.png']) fs.writeFileSync(path.join(files, n), Buffer.concat([PNG, Buffer.from(n)]));
  const writer = new Writer({ config: { workspace: ws }, dataDir: data, log: () => {} });
  const agent = new AgentCanvases({ dataDir: data, writer, bronze: new Bronze(data), log: () => {} });
  writer.agent = agent;
  const at = (n) => path.join(files, n).replace(/\\/g, '/');
  return { ws, data, writer, agent, board: path.join(ws, 'Board'), at };
}

const design = (at, extra = '') => `<Canvas name="Board"><Totem name="Design">${extra}<Area name="Main"><File path="${at('main.png')}"/></Area>`
  + `<Area name="Code"><File path="${at('code.png')}"/></Area></Totem></Canvas>`;

test('a file id is worked out from its totem, the file it names and how many came before it', () => {
  const a = fileIds('tm-1'), b = fileIds('tm-1');
  assert.equal(a({ path: 'C:\\x\\Main.PNG' }), b({ path: 'D:/y/main.png' }), 'the file name, any folder, any case');
  const c = fileIds('tm-1');
  assert.notEqual(c({ path: 'main.png' }), c({ path: 'main.png' }), 'the second of one file in a totem is told apart from the first');
  assert.notEqual(fileIds('tm-2')({ drop: 'd-1' }), fileIds('tm-1')({ drop: 'd-1' }), 'another totem, another id');
  assert.match(fileIds('tm-1')({ drop: 'd-1' }), /^f-[0-9a-f]{16}$/);
});

test('notex_read puts the ref on every <File>, replacing one sent back, and only with a canvas id', () => {
  const s = '<Totem id="tm-1" name="T"><Area name="A"><File path="a.png" ref="cv-000000000000/f-old"/><File drop="d-1"/></Area></Totem>';
  const out = withFileRefs(s, 'tm-1', 'cv-0123456789ab');
  const refs = [...out.matchAll(/ref="([^"]+)"/g)].map((m) => m[1]);
  const id = fileIds('tm-1');
  assert.deepEqual(refs, [`cv-0123456789ab/${id({ path: 'a.png' })}`, `cv-0123456789ab/${id({ drop: 'd-1' })}`]);
  assert.equal(withFileRefs(s, 'tm-1', null), s, 'no canvas id yet: nothing is made up');
});

test('an agent canvas gets its canvas id at render, and its files keep their ids from render to render', async (t) => {
  const { writer, agent, board, ws, at } = setup(t);
  const r = await writer.submit({ script: design(at), owner: 'claude' });
  assert.equal(r.status, 'written', JSON.stringify(r.result));
  const st = readFabric(board).state;
  assert.match(st.canvasId, CANVAS_ID);
  const ids = Object.fromEntries(st.files.map((f) => [f.name, f.id]));
  // Another write, a new text before the files: every file keeps its id, and the canvas its id.
  const r2 = await writer.submit({ script: design(at, '<Text>Screenshots of the design.</Text>'), owner: 'claude' });
  assert.equal(r2.status, 'written', JSON.stringify(r2.result));
  const st2 = readFabric(board).state;
  assert.equal(st2.canvasId, st.canvasId);
  assert.deepEqual(Object.fromEntries(st2.files.map((f) => [f.name, f.id])), ids);
  // The ref notex_read gives is the id in fabric.json, and resolves to that file's bytes.
  const [script] = agent.scripts('Board');
  const refs = [...withFileRefs(script.script, script.id, st.canvasId).matchAll(/ref="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(refs, [`${st.canvasId}/${ids['main.png']}`, `${st.canvasId}/${ids['code.png']}`]);
  const f = resolveRef(ws, refs[1]);
  assert.equal(f.canvas, 'Board');
  assert.equal(f.name, 'code.png');
  assert.equal(f.mime, 'image/png');
  assert.ok(f.data.equals(Buffer.concat([PNG, Buffer.from('code.png')])), 'the bytes of that file, not another');
});

test('a ref is found by its ids only: unknown, malformed or shared by two canvases is refused, never guessed', async (t) => {
  const { writer, board, ws, at } = setup(t);
  await writer.submit({ script: design(at), owner: 'claude' });
  const st = readFabric(board).state;
  const refused = (ref, code) => assert.throws(() => resolveRef(ws, ref), (e) => e instanceof RefError && e.code === code, ref);
  refused('main.png', 'bad-ref');
  refused('cv-ffffffffffff/' + st.files[0].id, 'no-canvas');
  refused(`${st.canvasId}/f-0000000000000000`, 'no-file');
  // A canvas folder copied outside File Fabric carries the same canvas id.
  fs.cpSync(board, path.join(ws, 'Board copy'), { recursive: true });
  assert.throws(() => resolveRef(ws, `${st.canvasId}/${st.files[0].id}`), (e) => e.code === 'two-canvases' && /Board copy/.test(e.message) && e.status === 409);
});

test('on the user\'s own canvas a file keeps its id for <Edit> and gains its ref', (t) => {
  const { ws } = setup(t);
  const dir = path.join(ws, 'Mine');
  fs.mkdirSync(path.join(dir, 'sources'));
  fs.writeFileSync(path.join(dir, 'sources', 'shot.png'), PNG);
  const state = { ...JSON.parse(empty()), areas: [{ id: 'a-1', name: 'Shots', polygons: [[{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 400, y: 300 }, { x: 0, y: 300 }]], containedFiles: ['f-9'] }],
    files: [{ id: 'f-9', name: 'shot.png', isImage: true, x: 100, y: 100, imageWidth: 80, imageHeight: 60, areaId: 'a-1' }] };
  fs.writeFileSync(path.join(dir, 'fabric.json'), JSON.stringify(state));
  assert.match(readOut(readFabric(dir)), /<File path="shot.png" id="f-9"(?! ref)/, 'no canvas id yet: no ref');
  fs.writeFileSync(path.join(dir, 'fabric.json'), JSON.stringify({ ...state, canvasId: 'cv-0123456789ab' }));
  assert.match(readOut(readFabric(dir)), /<File path="shot.png" id="f-9" ref="cv-0123456789ab\/f-9"/);
  assert.ok(resolveRef(ws, 'cv-0123456789ab/f-9').data.equals(PNG));
});
