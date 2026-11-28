/* notex_read's refs and the file a ref names, through NoteX's own HTTP server
 * (t-1267d9303d, t-865315659d). */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../engine/lib/server.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'notex-refserver-'));
const workspace = path.join(tmp, 'workspace');
const board = path.join(workspace, 'Board');
const shot = path.join(tmp, 'files', 'main.png');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('the main page')]);
let s;

before(async () => {
  fs.mkdirSync(board, { recursive: true });
  fs.writeFileSync(path.join(board, 'fabric.json'), JSON.stringify({ drawings: [], areas: [], files: [], links: [], totems: [], tables: [] }));
  fs.writeFileSync(path.join(board, 'agent.json'), '{}');
  fs.mkdirSync(path.dirname(shot));
  fs.writeFileSync(shot, PNG);
  s = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, runtimeFile: path.join(tmp, 'plugin', 'runtime.json'), log: () => {}, signals: false });
});
after(async () => { await s.stop(); fs.rmSync(tmp, { recursive: true, force: true }); });

const call = (method, p, body) => fetch(s.url + p, {
  method, body: body ? JSON.stringify(body) : undefined,
  headers: { 'x-notex-token': s.token, ...(body ? { 'content-type': 'application/json' } : {}) },
});

test('notex_read gives each file its ref, drawing a canvas from before canvas ids once, and the ref gives that file', async () => {
  assert.equal((await call('PUT', '/api/workspace', { path: workspace })).status, 200);
  const w = await (await call('POST', '/api/scripts', { script: `<Canvas name="Board"><Totem name="Design"><Area name="Main"><File path="${shot.replace(/\\/g, '/')}"/></Area></Totem></Canvas>`, owner: 'tester' })).json();
  assert.equal(w.entry.status, 'written', JSON.stringify(w.entry.result));
  // As a canvas drawn before canvas ids came: no id in its fabric.json.
  const st = JSON.parse(fs.readFileSync(path.join(board, 'fabric.json'), 'utf8'));
  delete st.canvasId;
  fs.writeFileSync(path.join(board, 'fabric.json'), JSON.stringify(st));

  const r = await (await call('GET', '/api/fabrics/Board/script')).json();
  assert.match(r.canvasId, /^cv-[0-9a-f]{12}$/, 'drawn once, it has its id');
  assert.match(r.script, /notex_file/);
  const ref = /<File [^>]*ref="([^"]+)"/.exec(r.script)[1];
  const now = JSON.parse(fs.readFileSync(path.join(board, 'fabric.json'), 'utf8'));
  assert.equal(ref, `${now.canvasId}/${now.files[0].id}`, 'the ref an agent reads is the id on disk');
  const again = await (await call('GET', '/api/fabrics/Board/script')).json();
  assert.equal(again.script, r.script, 'read again, the same refs');

  const f = await (await call('GET', `/api/files/${ref}`)).json();
  assert.deepEqual([f.canvas, f.name, f.mime, f.isImage], ['Board', 'main.png', 'image/png', true]);
  assert.ok(Buffer.from(f.data, 'base64').equals(PNG));
  const none = await call('GET', `/api/files/${now.canvasId}/f-0000000000000000`);
  assert.equal(none.status, 404);
  assert.match((await none.json()).error.message, /has no file/);
});
