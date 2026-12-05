/* Agent canvases: drawn from one script per totem, each kept with its
 * versions and last good copy, pinned in place, and placing what the user
 * dropped in the Inbox (t-3011840b7e, t-c42859ce48, t-0b88e8ea91,
 * t-b3ec8c9410, t-2fa309e6c8). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writer } from '../engine/lib/writer.js';
import { Bronze } from '../engine/lib/bronze.js';
import { AgentCanvases, addInto, withBoxIds } from '../engine/lib/agentcanvas.js';
import { readFabric } from '../engine/lib/fabric.js';
import { readOut } from '../engine/lib/readout.js';
import { buildPlaces } from '../engine/lib/places.js';
import { parseScript, ScriptError } from '../engine/lib/script.js';

// A totem's file, from layout.json: named from its id since t-a484b5d0de.
const fileOf = (data, name, canvas = 'Board') => JSON.parse(fs.readFileSync(path.join(data, 'agent-canvases', canvas, 'layout.json'), 'utf8')).totems.find((x) => x.name === name).file;

const PDF = Buffer.from('%PDF-1.7\n1 0 obj << >> endobj\n%%EOF\n');

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notex-agent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, 'ws');
  const data = path.join(root, 'data');
  for (const name of ['Board', 'Notes']) {
    fs.mkdirSync(path.join(ws, name), { recursive: true });
    fs.writeFileSync(path.join(ws, name, 'fabric.json'), JSON.stringify({ drawings: [], areas: [], files: [], links: [], totems: [], tables: [], fabricColor: '#202020', camera: { x: 5, y: 6, zoom: 1 } }));
  }
  fs.writeFileSync(path.join(ws, 'Board', 'agent.json'), '{}');
  const logs = [];
  const writer = new Writer({ config: { workspace: ws }, dataDir: data, log: (m) => logs.push(m) });
  const bronze = new Bronze(data);
  const agent = new AgentCanvases({ dataDir: data, writer, bronze, log: (m) => logs.push(m) });
  writer.agent = agent;
  const board = path.join(ws, 'Board');
  const places = () => [...buildPlaces(readFabric(board)).places.values()].map((p) => p.address).filter(Boolean);
  const totemsAt = () => Object.fromEntries(readFabric(board).state.totems.map((x) => [x.name, x.x]));
  return { root, ws, data, writer, bronze, agent, board, places, totemsAt, logs };
}

const totem = (name, body, canvas = 'Board') => `<Canvas name="${canvas}"><Totem name="${name}">${body}</Totem></Canvas>`;

test('drop="d-..." is read by the parser: empty words, and path or drop on a File', () => {
  const p = parseScript(totem('T', '<Note name="Idea" drop="d-0123456789"/>'));
  assert.equal(p.totem.children[0].attrs.drop, 'd-0123456789');
  assert.equal(parseScript(totem('T', '<File drop="d-0123456789"/>')).totem.children[0].attrs.drop, 'd-0123456789');
  assert.throws(() => parseScript(totem('T', '<Note name="Idea" drop="d-0123456789">words</Note>')), /takes its words from the drop/);
  assert.throws(() => parseScript(totem('T', '<File/>')), /<File> needs path/);
  assert.throws(() => parseScript(totem('T', '<File path="a.pdf" drop="d-0123456789"/>')), /path or drop, not both/);
  assert.throws(() => parseScript(totem('T', '<Text drop="42"/>')), (e) => e instanceof ScriptError && /not a drop id/.test(e.message));
});

test('a totem script on an agent canvas is kept as that totem\'s file and drawn', async (t) => {
  const { writer, agent, data, board, places } = setup(t);
  const e = await writer.submit({ script: totem('Engine', '<Area name="Ingest"><Note name="Todo">- [ ] chunker</Note></Area>'), owner: 'claude' });
  assert.equal(e.status, 'written', JSON.stringify(e.result));
  assert.deepEqual(e.result.totems, [{ totem: 'Engine', drawn: 'new', errors: [] }]);
  assert.ok(places().includes('Engine (totem) > Ingest > Todo (note)'));
  const file = fileOf(data, 'Engine');
  const dir = path.join(data, 'agent-canvases', 'Board');
  assert.match(fs.readFileSync(path.join(dir, file), 'utf8'), /chunker/);
  assert.equal(fs.readFileSync(path.join(dir, 'good', file), 'utf8'), fs.readFileSync(path.join(dir, file), 'utf8'));
  const st = readFabric(board).state;
  assert.equal(st.fabricColor, '#202020', 'the canvas keeps its own settings');
  assert.deepEqual(st.camera, { x: 5, y: 6, zoom: 1 });
  assert.equal(agent.scripts('Board')[0].owner, 'claude');
});

test('a new version replaces its totem, keeps the old among the versions, and leaves the others pinned', async (t) => {
  const { writer, data, places, totemsAt } = setup(t);
  await writer.submit({ script: totem('Engine', '<Area name="Ingest"><Note name="Todo">- [ ] chunker</Note></Area>'), owner: 'claude' });
  await writer.submit({ script: totem('Search', '<Area name="Hybrid"><Text>BM25 and vectors.</Text></Area>'), owner: 'claude' });
  const before = totemsAt();
  assert.ok(before.Search > before.Engine);
  // The same version again changes nothing on the canvas.
  await writer.submit({ script: totem('Search', '<Area name="Hybrid"><Text>BM25 and vectors.</Text></Area>'), owner: 'claude' });
  assert.deepEqual(totemsAt(), before);
  const r = await writer.submit({ script: totem('Engine', '<Area name="Ingest"><Note name="Todo">- [x] chunker</Note><Text>Done on Thursday.</Text></Area>'), owner: 'claude' });
  assert.equal(r.status, 'written', JSON.stringify(r.result));
  assert.ok(places().includes('Engine (totem) > Ingest > Todo (note)'));
  assert.ok(places().includes('Search (totem) > Hybrid'));
  assert.deepEqual(totemsAt(), before, 'a taller Engine pushes nothing sideways');
  const versions = path.join(data, 'agent-canvases', 'Board', 'versions', fileOf(data, 'Engine').replace(/\.totem$/, ''));
  const kept = fs.readdirSync(versions);
  assert.equal(kept.length, 1);
  assert.match(fs.readFileSync(path.join(versions, kept[0]), 'utf8'), /\[ \] chunker/);
});

test('a totem that grows wider pushes the totem after it, never the one before', async (t) => {
  const { writer, totemsAt } = setup(t);
  await writer.submit({ script: totem('A', '<Area name="One"><Text>a</Text></Area>'), owner: 'claude' });
  await writer.submit({ script: totem('B', '<Area name="Two"><Text>b</Text></Area>'), owner: 'claude' });
  const was = totemsAt();
  // It keeps its box One: a whole totem may not drop a box (t-a19b148b6b).
  const wide = '<Row>' + ['One', 'P', 'Q', 'R', 'S'].map((n) => `<Area name="${n}"><Text>${n === 'One' ? 'a' : 'wide'}</Text></Area>`).join('') + '</Row>';
  await writer.submit({ script: totem('A', wide), owner: 'claude' });
  const now = totemsAt();
  assert.ok(Math.abs(now.A - was.A) > 0, 'A is centred over its wider content');
  assert.ok(now.B > was.B, 'B moved right to stay clear of A');
});

test('<Edit> and <Remove> name a box by its lasting id on an agent canvas, and a script that does not draw changes nothing', async (t) => {
  const { writer, board } = setup(t);
  await writer.submit({ script: totem('Engine', '<Area name="Ingest"><Text>x</Text></Area>'), owner: 'claude' });
  const before = fs.readFileSync(path.join(board, 'fabric.json'), 'utf8');
  const edit = await writer.submit({ script: '<Canvas name="Board"><Edit id="a-1">y</Edit></Canvas>', owner: 'claude' });
  assert.equal(edit.status, 'refused');
  assert.match(edit.result.message, /names a box by its lasting id, id="bx-\.\.\."/);
  const lost = await writer.submit({ script: '<Add canvas="Board" at="Engine (totem) > Nowhere"><Text>y</Text></Add>', owner: 'claude' });
  assert.equal(lost.status, 'refused');
  assert.match(lost.result.message, /names no place in Engine's script.*"Engine \(totem\) > Ingest"/);
  const noTotem = await writer.submit({ script: '<Add canvas="Board" at="Other (totem) > Ingest"><Text>y</Text></Add>', owner: 'claude' });
  assert.equal(noTotem.status, 'refused');
  assert.match(noTotem.result.message, /no totem "Other"/);
  const bad = await writer.submit({ script: totem('Engine', '<Area name="Ingest"><Text>x</Text></Area><File path="C:/no/such/file.pdf"/>'), owner: 'claude' });
  assert.equal(bad.status, 'refused');
  assert.match(bad.result.message, /no file at/);
  assert.equal(fs.readFileSync(path.join(board, 'fabric.json'), 'utf8'), before);
});

test('a script that no longer draws is drawn from its last good version, and the others are untouched', async (t) => {
  const { writer, agent, data, places, logs } = setup(t);
  await writer.submit({ script: totem('Engine', '<Area name="Ingest"><Text>x</Text></Area>'), owner: 'claude' });
  await writer.submit({ script: totem('Search', '<Area name="Hybrid"><Text>y</Text></Area>'), owner: 'claude' });
  // Someone edits the Engine script by hand and breaks it.
  fs.writeFileSync(path.join(data, 'agent-canvases', 'Board', fileOf(data, 'Engine')), '<Canvas name="Board"><Totem name="Engine"><Area name="Ingest">');
  const r = await writer.serial(() => agent.render('Board'));
  assert.equal(r.totems.find((x) => x.totem === 'Engine').drawn, 'good');
  assert.match(r.totems.find((x) => x.totem === 'Engine').errors[0], /^current: /);
  assert.equal(r.totems.find((x) => x.totem === 'Search').drawn, 'current');
  assert.ok(places().includes('Engine (totem) > Ingest'));
  assert.ok(places().includes('Search (totem) > Hybrid'));
  assert.ok(logs.some((m) => /Engine drawn from its last good script/.test(m)));
  // With its good copy gone too, it is left out and the rest still draws.
  fs.rmSync(path.join(data, 'agent-canvases', 'Board', 'good', fileOf(data, 'Engine')));
  const r2 = await writer.serial(() => agent.render('Board'));
  assert.equal(r2.totems.find((x) => x.totem === 'Engine').drawn, 'none');
  assert.ok(!places().some((a) => a.startsWith('Engine')));
  assert.ok(places().includes('Search (totem) > Hybrid'));
});

test('drops are placed from bronze: words into a note, a file under the name it was dropped with', async (t) => {
  const { writer, bronze, board, places } = setup(t);
  const words = bronze.land({ text: '- [ ] read the survey\n- [ ] list the gaps', canvas: 'Board' });
  const paper = bronze.land({ bytes: PDF, name: 'Lit survey.pdf', canvas: 'Board' });
  const r = await writer.submit({ script: totem('Reading', `<Area name="Papers"><Note name="Plan" drop="${words.id}"/><File drop="${paper.id}"/></Area>`), owner: 'claude' });
  assert.equal(r.status, 'written', JSON.stringify(r.result));
  const st = readFabric(board).state;
  assert.equal(st.areas.find((a) => a.name === 'Plan').textContent, '- [ ] read the survey\n- [ ] list the gaps');
  assert.equal(st.files[0].name, 'Lit survey.pdf');
  assert.deepEqual(fs.readFileSync(path.join(board, 'sources', 'Lit survey.pdf')), PDF);
  assert.ok(places().includes('Reading (totem) > Papers > Plan (note)'));
  assert.equal(bronze.get(words.id).status, 'placed');
  assert.equal(bronze.get(paper.id).status, 'placed');
  assert.deepEqual(r.result.placed.sort(), [words.id, paper.id].sort());
});

test('a drop is refused on a canvas the user did not choose for it, or in the wrong tag', async (t) => {
  const { writer, bronze } = setup(t);
  const waiting = bronze.land({ text: 'not yet' });
  const typed = bronze.land({ text: 'typed', canvas: 'Board' });
  const paper = bronze.land({ bytes: PDF, name: 'p.pdf', canvas: 'Board' });
  const r1 = await writer.submit({ script: totem('T', `<Note name="N" drop="${waiting.id}"/>`), owner: 'claude' });
  assert.match(r1.result.message, /has not chosen a canvas for it yet/);
  const r2 = await writer.submit({ script: totem('T', `<File drop="${typed.id}"/>`), owner: 'claude' });
  assert.match(r2.result.message, /is typed text - place it with <Note/);
  const r3 = await writer.submit({ script: totem('T', `<Note name="N" drop="${paper.id}"/>`), owner: 'claude' });
  assert.match(r3.result.message, /is a PDF - place it with <File drop=/);
  const r4 = await writer.submit({ script: totem('T', '<Note name="N" drop="d-0000000000"/>'), owner: 'claude' });
  assert.match(r4.result.message, /not in the Inbox/);
  assert.equal(bronze.get(typed.id).status, 'queued', 'nothing refused is marked placed');
});

test('a canvas not assigned to the agent is still written item by item', async (t) => {
  const { writer, ws, data } = setup(t);
  const e = await writer.submit({ script: totem('Mine', '<Area name="Box"><Text>x</Text></Area>', 'Notes'), owner: 'claude' });
  assert.equal(e.status, 'written');
  assert.equal(e.result.totems, undefined);
  assert.equal(fs.existsSync(path.join(data, 'agent-canvases', 'Notes')), false);
  assert.ok(readFabric(path.join(ws, 'Notes')).state.totems.some((x) => x.name === 'Mine'));
});

/* Every totem's items, by the totem NoteX drew them for, and whether
 * CanvasX's own grouping gives each item to that totem. */
async function spacing(board, agent) {
  const { magneticTotems } = await import('../engine/lib/rules.js');
  const st = readFabric(board).state;
  const by = new Map();
  for (const k of ['areas', 'drawings', 'files']) for (const it of st[k] || []) if (it.linkedTotemId) (by.get(it.linkedTotemId) || by.set(it.linkedTotemId, new Set()).get(it.linkedTotemId)).add(it.id);
  for (const t of st.totems) (by.get(t.id) || by.set(t.id, new Set()).get(t.id)).add(t.id);
  const reach = Object.fromEntries(st.totems.map((t) => [t.name, agent.reachOf(st, by.get(t.id))]));
  const wrong = [...magneticTotems(st)].filter(([item, totem]) => item.linkedTotemId && item.linkedTotemId !== totem.id).map(([item]) => item.name || item.id);
  return { reach, wrong };
}

test('totems stay TOTEM_GAP apart and CanvasX\'s grouping gives each only its own, as one grows (t-5c984630aa)', async (t) => {
  const { writer, board, agent } = setup(t);
  const { TOTEM_GAP } = await import('../engine/lib/agentcanvas.js');
  const { FIELD, CHAIN } = await import('../engine/lib/rules.js');
  assert.deepEqual([FIELD, CHAIN, TOTEM_GAP], [750, 450, 1600], 'CanvasX\'s field and reach, 1.5 times 500 and 300, and the gap beyond them');
  await writer.submit({ script: totem('A', '<Area name="One"><Text>a</Text></Area>'), owner: 'claude' });
  await writer.submit({ script: totem('B', '<Area name="Two"><Text>b</Text></Area>'), owner: 'claude' });
  for (const n of [2, 4, 6]) {
    // Box One stays: a whole totem may not drop a box (t-a19b148b6b).
    const row = '<Row><Area name="One"><Text>a</Text></Area>' + Array.from({ length: n }, (_, i) => `<Area name="Box ${i}"><Text>wide</Text></Area>`).join('') + '</Row>';
    assert.equal((await writer.submit({ script: totem('A', row), owner: 'claude' })).status, 'written');
    const { reach, wrong } = await spacing(board, agent);
    assert.ok(reach.B.minX - reach.A.maxX >= TOTEM_GAP - 1, `A has ${n} boxes: B starts ${Math.round(reach.B.minX - reach.A.maxX)} right of A`);
    assert.deepEqual(wrong, []);
  }
  assert.ok(agent.activity('Board').some((a) => a.what === 'spaced' && a.totems.includes('B')), 'the move is in the activity');
});

test('an empty totem - just its marker - is kept clear too, and a canvas spaced at 800 is re-spaced at its next render', async (t) => {
  const { writer, board, agent, data } = setup(t);
  const { TOTEM_GAP } = await import('../engine/lib/agentcanvas.js');
  await writer.submit({ script: totem('Forza 6', '<Row><Area name="McLaren"><Text>m</Text></Area><Area name="Nissan"><Text>n</Text></Area></Row>'), owner: 'claude' });
  await writer.submit({ script: totem('Screenshots', ''), owner: 'claude' });
  // As TEST NOTEX was: the empty totem pinned only 800 right of Forza 6.
  const file = path.join(data, 'agent-canvases', 'Board', 'layout.json');
  const layout = JSON.parse(fs.readFileSync(file, 'utf8'));
  const forza = (await spacing(board, agent)).reach['Forza 6'];
  layout.totems.find((x) => x.name === 'Screenshots').at = { x: Math.round(forza.maxX + 800), y: 0 };
  fs.writeFileSync(file, JSON.stringify(layout));
  agent.render('Board');
  let s = await spacing(board, agent);
  assert.ok(s.reach.Screenshots.minX - s.reach['Forza 6'].maxX >= TOTEM_GAP - 1, 're-spaced at the next render');
  // Forza 6 gains a third image box: the empty Screenshots moves on, and takes none of it.
  await writer.submit({ script: totem('Forza 6', '<Row><Area name="McLaren"><Text>m</Text></Area><Area name="Nissan"><Text>n</Text></Area><Area name="Ferrari"><Text>f</Text></Area></Row>'), owner: 'claude' });
  s = await spacing(board, agent);
  assert.ok(s.reach.Screenshots.minX - s.reach['Forza 6'].maxX >= TOTEM_GAP - 1);
  assert.deepEqual(s.wrong, []);
});

/* ------------------------------------------------------------ sub-totems */

const BOOK = '<Note name="Intro">What the book is about</Note>'
  + '<SubTotem name="Chapter 1"><Area name="Notes"><Note name="Key idea">first idea</Note></Area></SubTotem>'
  + '<SubTotem name="Chapter 2"><Area name="Notes"><Note name="Key idea">second idea</Note></Area><Text>Read twice.</Text></SubTotem>';

test('<SubTotem> goes straight inside <Totem>, one level, with names of its own (t-64e1acbf09)', () => {
  const p = parseScript(totem('Book', BOOK));
  assert.deepEqual(p.totem.children.map((c) => c.tag), ['Note', 'SubTotem', 'SubTotem']);
  // Boxes are named under their sub-totem, so two chapters may both hold "Notes".
  assert.deepEqual(p.boxes.map((b) => b.path.join(' > ')).filter((x) => x.endsWith('Notes')), ['Chapter 1 > Notes', 'Chapter 2 > Notes']);
  assert.throws(() => parseScript(totem('Book', '<Area name="A"><SubTotem name="X"><Text>x</Text></SubTotem></Area>')), /cannot go inside <Area>|<SubTotem>/);
  assert.throws(() => parseScript(totem('Book', '<SubTotem name="X"><SubTotem name="Y"><Text>y</Text></SubTotem></SubTotem>')), /<SubTotem>/);
  assert.throws(() => parseScript(totem('Book', '<SubTotem name="X"><Text>a</Text></SubTotem><SubTotem name="x"><Text>b</Text></SubTotem>')), /two sub-totems here are both called "x"/);
});

test('a totem with sub-totems is drawn with each sub-totem\'s marker over its own boxes, and CanvasX\'s grouping agrees (t-5f45cfc21a)', async (t) => {
  const { writer, board, places } = setup(t);
  const { magneticTotems } = await import('../engine/lib/rules.js');
  const { readOut } = await import('../engine/lib/readout.js');
  const { dropAddresses } = await import('../engine/lib/agentcanvas.js');
  const e = await writer.submit({ script: totem('Book', BOOK), owner: 'claude' });
  assert.equal(e.status, 'written', JSON.stringify(e.result));
  const fabric = readFabric(board);
  const st = fabric.state;
  const book = st.totems.find((x) => x.name === 'Book');
  const subs = st.totems.filter((x) => x.parentTotemId === book.id).map((x) => x.name);
  assert.deepEqual(subs, ['Chapter 1', 'Chapter 2']);
  const all = places();
  assert.ok(all.includes('Book (totem) > Intro (note)'));
  assert.ok(all.includes('Book (totem) > Chapter 1 (sub-totem) > Notes > Key idea (note)'));
  assert.ok(all.includes('Book (totem) > Chapter 2 (sub-totem) > Notes > Key idea (note)'));
  // CanvasX, grouping by nearness, gives every box to the totem or sub-totem NoteX drew it for.
  const groups = magneticTotems(st);
  const wrong = [...st.areas, ...st.drawings].filter((item) => item.linkedTotemId && (groups.get(item) || {}).id !== item.linkedTotemId).map((item) => item.name || item.id);
  assert.deepEqual(wrong, [], 'every box is claimed, and by its own totem or sub-totem');
  const ch1 = st.totems.find((x) => x.name === 'Chapter 1');
  assert.ok(st.areas.some((a) => a.linkedTotemId === ch1.id && a.name === 'Notes'));
  // notex_read reads it back as written.
  const out = readOut(fabric);
  assert.match(out, /<Totem name="Book"[^>]*>[\s\S]*<SubTotem name="Chapter 1"[\s\S]*<SubTotem name="Chapter 2"/);
  assert.deepEqual(dropAddresses(parseScript(totem('Book', '<SubTotem name="Cars"><Area name="GTR"><File drop="d-0123456789"/></Area></SubTotem>'))), [{ id: 'd-0123456789', address: 'Book (totem) > Cars (sub-totem) > GTR' }]);
});

test('a totem of sub-totems only keeps them clear of its own marker', async (t) => {
  const { writer, board } = setup(t);
  const { magneticTotems } = await import('../engine/lib/rules.js');
  const { SUB_GAP } = await import('../engine/lib/layout.js');
  const cars = '<SubTotem name="Nissan GTR"><Row><Area name="Front"><Text>f</Text></Area><Area name="Back"><Text>b</Text></Area><Area name="Side"><Text>s</Text></Area></Row></SubTotem>'
    + '<SubTotem name="Ferrari 296"><Area name="Track"><Text>t</Text></Area></SubTotem>';
  assert.equal((await writer.submit({ script: totem('Forza 6', cars), owner: 'claude' })).status, 'written');
  const st = readFabric(board).state;
  const top = st.totems.find((x) => !x.parentTotemId);
  for (const s of st.totems.filter((x) => x.parentTotemId)) assert.ok(s.y - top.y >= SUB_GAP, `${s.name} is ${s.y - top.y} below the totem's marker`);
  const groups = magneticTotems(st);
  assert.deepEqual([...st.areas, ...st.drawings].filter((item) => item.linkedTotemId && (groups.get(item) || {}).id !== item.linkedTotemId).map((item) => item.name || item.id), []);
});

/* --------------------------------------------------------------- images */

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 240"><rect width="400" height="240" fill="#4f46e5"/><text x="20" y="40" fill="#fff">Lap times</text></svg>';
const chart = (svg = SVG, name = 'Lap times') => `<Image name="${name}"><![CDATA[${svg}]]></Image>`;

test('an <Image> is one small SVG that runs nothing and links nowhere, sized by its viewBox (t-144620fead)', async () => {
  const { svgProblem } = await import('../engine/lib/script.js');
  const { svgSize } = await import('../engine/lib/measure.js');
  assert.equal(svgProblem(SVG), null);
  assert.equal(svgProblem('<?xml version="1.0"?>\n<svg width="10" height="10"><use href="#a"/></svg>'), null);
  assert.match(svgProblem('<svg><script>alert(1)</script></svg>'), /<script>/);
  assert.match(svgProblem('<svg onload="x()"></svg>'), /event handlers/);
  assert.match(svgProblem('<svg><foreignObject/></svg>'), /foreignObject/);
  assert.match(svgProblem('<svg><script/></svg>'), /<script>/);
  assert.match(svgProblem('<svg><image href="https://example.com/a.png"/></svg>'), /nothing outside it/);
  assert.match(svgProblem('<svg>' + 'x'.repeat(61_000) + '</svg>'), /60 KB/);
  assert.match(svgProblem('just words'), /starting with <svg>/);
  assert.throws(() => parseScript(totem('T', '<Image name="C"><svg></svg></Image>')), /holds its SVG inside <!\[CDATA\[/);
  assert.deepEqual(svgSize(SVG), { w: 400, h: 240 });
  assert.deepEqual(svgSize('<svg width="300" viewBox="0 0 600 200">'), { w: 300, h: 100 });
  assert.equal(svgSize('<svg>'), null);
});

test('an agent\'s <Image> is saved as <name>.svg in sources and placed as an image; another drawing of that name gets a name of its own (t-1e8cdd344a)', async (t) => {
  const { writer, board, agent } = setup(t);
  const { readOut } = await import('../engine/lib/readout.js');
  const e = await writer.submit({ script: totem('Laps', `<Area name="Spa">${chart()}</Area>`), owner: 'claude' });
  assert.equal(e.status, 'written', JSON.stringify(e.result));
  const file = path.join(board, 'sources', 'Lap times.svg');
  assert.equal(fs.readFileSync(file, 'utf8'), SVG);
  const img = readFabric(board).state.files.find((f) => f.name === 'Lap times.svg');
  assert.equal(img.isImage, true);
  assert.ok(Math.abs(img.imageWidth / img.imageHeight - 400 / 240) < 0.02, 'shown in its own proportions');
  assert.match(readOut(readFabric(board)), /<File path="Lap times\.svg"/);
  // Drawn again unchanged: the same file, no copy beside it.
  agent.render('Board');
  assert.deepEqual(fs.readdirSync(path.join(board, 'sources')), ['Lap times.svg']);
  // A different drawing under the same name, in another totem, does not overwrite the first.
  const other = SVG.replace('#4f46e5', '#16a34a');
  assert.equal((await writer.submit({ script: totem('Laps 2', chart(other)), owner: 'claude' })).status, 'written');
  const names = fs.readdirSync(path.join(board, 'sources')).sort();
  assert.equal(names.length, 2);
  assert.equal(fs.readFileSync(file, 'utf8'), SVG);
  assert.ok(names.some((n) => /^Lap times \([0-9a-f]{8}\)\.svg$/.test(n)), names.join(', '));
});

test('an ask must keep an <Image> by name, and may redraw it', async () => {
  const { checkArrangement } = await import('../engine/lib/arranger.js');
  const before = [{ name: 'Laps', script: totem('Laps', chart()) }];
  assert.equal(checkArrangement([totem('Laps', chart(SVG.replace('400', '500')))], 'Board', before).reason, undefined);
  assert.match(checkArrangement([totem('Laps', '<Text>no picture</Text>')], 'Board', before).reason, /it lost the image "Lap times"/);
});

test('an <Add> on an agent canvas goes into the totem\'s kept script, every other character as it was, and is drawn (t-3425488a33)', async (t) => {
  const { writer, agent, data, places } = setup(t);
  const plan = [
    '<Canvas name="Board">',
    '  <Totem name="Plan">',
    '    <Area name="Build">',
    '      <Note name="Box 1">- [ ] parser &amp; tests</Note>',
    '      <Note name="Box 2">- [x] layout</Note>',
    '      <Link from="Box 1" to="Box 2"/>',
    '    </Area>',
    '    <Area name="Later"/>',
    '  </Totem>',
    '</Canvas>',
  ].join('\n');
  assert.equal((await writer.submit({ script: plan, owner: 'claude' })).status, 'written');
  const file = fileOf(data, 'Plan');
  const kept = agent.read('Board', file);

  const add = await writer.submit({ script: [
    '<Add canvas="Board" at="Plan (totem) > Build">',
    '      <Note name="Box 3">- [ ] ship it</Note>',
    '      <Link from="Box 2" to="Box 3"/>',
    '      <Link from="Box 3" to="Box 1"/>',
    '</Add>',
  ].join('\n'), owner: 'codex' });
  assert.equal(add.status, 'written', JSON.stringify(add.result));
  const now = agent.read('Board', file);
  const cut = kept.indexOf('    </Area>');
  // Only the new note gains an id (t-992fe0054e); every other character is as it was.
  const box3 = /<Note id="(bx-[0-9a-f]{10})" name="Box 3">/.exec(now);
  assert.ok(box3, now);
  assert.equal(now, `${kept.slice(0, cut)}      <Note id="${box3[1]}" name="Box 3">- [ ] ship it</Note>\n      <Link from="Box 2" to="Box 3"/>\n      <Link from="Box 3" to="Box 1"/>\n${kept.slice(cut)}`);
  assert.ok(places().includes('Plan (totem) > Build > Box 3 (note)'));
  assert.ok(places().includes('Plan (totem) > Build > Box 1 (note)'));
  // The script it replaced is among the versions, as for a whole script.
  const versions = path.join(data, 'agent-canvases', 'Board', 'versions', file.replace(/\.totem$/, ''));
  assert.equal(fs.readFileSync(path.join(versions, fs.readdirSync(versions)[0]), 'utf8'), kept);

  // An empty <Area .../> opens to take it; the totem itself takes one too.
  assert.equal((await writer.submit({ script: '<Add canvas="Board" at="Plan (totem) > Later"><Note name="Idea">one</Note></Add>', owner: 'claude' })).status, 'written');
  assert.equal((await writer.submit({ script: '<Add canvas="Board" at="Plan"><Area name="Notes"><Text>loose</Text></Area></Add>', owner: 'claude' })).status, 'written');
  assert.ok(places().includes('Plan (totem) > Later > Idea (note)'));
  assert.ok(places().includes('Plan (totem) > Notes'));
  assert.match(agent.read('Board', file), /<Area id="bx-[0-9a-f]{10}" name="Later">\n<Note id="bx-[0-9a-f]{10}" name="Idea">one<\/Note>\n<\/Area>/);

  // What would not draw as a whole totem is refused, and changes nothing.
  const before = agent.read('Board', file);
  const dup = await writer.submit({ script: '<Add canvas="Board" at="Plan (totem) > Build"><Link from="Box 3" to="Nowhere"/></Add>', owner: 'claude' });
  assert.equal(dup.status, 'refused');
  assert.match(dup.result.message, /with the <Add> put into Plan's script/);
  assert.equal(agent.read('Board', file), before);
});

test('addInto finds a sub-totem\'s area by its full address, and a closing tag on the same line', () => {
  const kept = '<Canvas name="B"><Totem name="Book"><SubTotem name="Ch 1"><Area name="Notes"><Text>a</Text></Area></SubTotem></Totem></Canvas>';
  const r = addInto(kept, '<Add canvas="B" at="Book (totem) > Ch 1 (sub-totem) > Notes"><Text>b</Text></Add>');
  assert.equal(r.script, kept.replace('<Text>a</Text></Area>', '<Text>a</Text><Text>b</Text></Area>'));
  assert.throws(() => addInto(kept, '<Add canvas="B" at="Book (totem) > Notes"><Text>b</Text></Add>'), /names no place in Book's script.*Ch 1 \(sub-totem\) > Notes/);
});

test('a plan label is read from <Totem>, tidied like a name, and refused empty or where it does not go (t-dc90da5012)', () => {
  assert.equal(parseScript(totem('Plan 2', '<Area name="A"><Text>x</Text></Area>').replace('<Totem name="Plan 2">', '<Totem name="Plan 2" plan="  AutomatU   Build ">')).totem.attrs.plan, 'AutomatU Build');
  assert.throws(() => parseScript(totem('P', '<Text>x</Text>').replace('<Totem name="P">', '<Totem name="P" plan=" ">')), /names no plan/);
  assert.throws(() => parseScript(totem('P', '<Text>x</Text>').replace('<Totem name="P">', `<Totem name="P" plan="${'p'.repeat(121)}">`)), /plan is longer than 120/);
  assert.throws(() => parseScript(totem('P', '<SubTotem name="S" plan="X"><Text>x</Text></SubTotem>')), /<SubTotem> takes no attribute "plan"/);
});

test('on an agent canvas the plan label stays in the script through an <Add>, and is on the drawn totem', async (t) => {
  const { writer, agent, data, board } = setup(t);
  const plan = '<Canvas name="Board"><Totem name="Build Plan 2" plan="AutomatU"><Area name="Slices"><Note name="32. Agent settings">- [ ] one</Note></Area></Totem></Canvas>';
  assert.equal((await writer.submit({ script: plan, owner: 'claude' })).status, 'written');
  assert.equal((await writer.submit({ script: '<Add canvas="Board" at="Build Plan 2 (totem) > Slices"><Note name="33. Next">- [ ] two</Note></Add>', owner: 'claude' })).status, 'written');
  assert.match(agent.read('Board', fileOf(data, 'Build Plan 2')), /<Totem (id="tm-[0-9a-f]{10}" )?name="Build Plan 2" plan="AutomatU">[\s\S]*33\. Next/);
  assert.match(agent.scripts('Board')[0].script, /<Totem id="tm-[0-9a-f]{10}" name="Build Plan 2" plan="AutomatU">/);
  const drawn = readFabric(board).state.totems.find((x) => x.name === 'Build Plan 2');
  assert.equal(drawn.plan, 'AutomatU');
  // A whole script sent back without it takes the label off: it is the script's.
  assert.equal((await writer.submit({ script: agent.scripts('Board')[0].script.replace(' plan="AutomatU"', ''), owner: 'claude' })).status, 'written');
  assert.equal(readFabric(board).state.totems.find((x) => x.name === 'Build Plan 2').plan, undefined);
});

test('on the user\'s canvas a labelled totem keeps its plan in fabric.json, through a hand edit, and the read-out shows it', async (t) => {
  const { writer, ws } = setup(t);
  const e = await writer.submit({ script: '<Canvas name="Notes"><Totem name="RAGX plan" plan="RAGX"><Area name="Next"><Text>x</Text></Area></Totem></Canvas>', owner: 'claude' });
  assert.equal(e.status, 'written', JSON.stringify(e.result));
  const file = path.join(ws, 'Notes', 'fabric.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const tm = saved.totems.find((x) => x.name === 'RAGX plan');
  assert.equal(tm.plan, 'RAGX');
  // What CanvasX does on a hand edit: the totem changed in place, the state written whole.
  tm.name = 'RAGX plan (renamed)';
  tm.x += 40;
  fs.writeFileSync(file, JSON.stringify(saved, null, 2));
  const out = readOut(readFabric(path.join(ws, 'Notes')));
  assert.match(out, /<Totem name="RAGX plan \(renamed\)" id="[^"]+" owner="claude" plan="RAGX">/);
  // Pasted back as a new totem, the plan is taken; the id and owner a read-out shows are not.
  assert.ok(parseScript('<Canvas name="Notes"><Totem name="Again" plan="RAGX"><Text>x</Text></Totem></Canvas>'));
});

/* Lasting box ids on agent canvases (t-992fe0054e, t-8afe7c3017). */
const BX = /^bx-[0-9a-f]{10}$/;
const idsIn = (text) => [...text.matchAll(/<(\w+) id="(bx-[0-9a-f]{10})" name="([^"]*)"/g)].map((m) => ({ tag: m[1], id: m[2], name: m[3] }));

test('a bx- id is read on a box, note, text, scroll box and sub-totem, and refused anywhere else, malformed, or twice', () => {
  const p = parseScript(totem('T', '<SubTotem id="bx-0000000001" name="S"><Area id="bx-0000000002" name="A"><Note id="bx-0000000003" name="N">x</Note><Text id="bx-0000000004">t</Text></Area></SubTotem>'));
  assert.equal(p.totem.children[0].attrs.id, 'bx-0000000001');
  assert.throws(() => parseScript(totem('T', '<Image id="bx-0000000005" name="I"><![CDATA[<svg viewBox="0 0 1 1"></svg>]]></Image>')), /takes no id/);
  assert.throws(() => parseScript(totem('T', '<Area id="17964640937293691c97" name="A"><Text>x</Text></Area>')), /takes no id/);
  assert.throws(() => parseScript(totem('T', '<Area id="bx-0000000002" name="A"><Text>x</Text></Area><Area id="bx-0000000002" name="B"><Text>y</Text></Area>')), /id bx-0000000002 is on two boxes/);
});

test('a saved totem carries an id on every box, the canvas uses it, and it lasts through other writes', async (t) => {
  const { writer, agent, data, board } = setup(t);
  const plan = totem('Plan', '<SubTotem name="Phase 1"><Area name="Build"><Note name="Box 1">- [ ] one</Note><Text>why</Text></Area></SubTotem>');
  assert.equal((await writer.submit({ script: plan, owner: 'claude' })).status, 'written');
  const kept = agent.read('Board', fileOf(data, 'Plan'));
  const ids = idsIn(kept);
  assert.deepEqual(ids.map((x) => x.name), ['Phase 1', 'Build', 'Box 1']);
  assert.ok(ids.every((x) => BX.test(x.id)));
  assert.match(kept, /<Text id="bx-[0-9a-f]{10}">why<\/Text>/);
  const onCanvas = () => {
    const st = readFabric(board).state;
    return new Set([...st.areas, ...st.drawings, ...st.totems].map((x) => x.id));
  };
  for (const { id } of ids) assert.ok(onCanvas().has(id), id);
  // Another totem written: the canvas is drawn again, and these boxes keep their ids; none counts as removed.
  const other = await writer.submit({ script: totem('Other', '<Area name="X"><Text>x</Text></Area>'), owner: 'claude' });
  assert.equal(other.status, 'written');
  for (const { id } of ids) assert.ok(onCanvas().has(id), id);
  assert.equal(other.result.removed, 0);
});

test('a whole script sent back without ids keeps each box\'s id by its address; a renamed box keeps the id it carries; a new box gets one', async (t) => {
  const { writer, agent, data } = setup(t);
  await writer.submit({ script: totem('Plan', '<Area name="Build"><Note name="Box 1">- [ ] one</Note></Area><Area name="Later"><Text>x</Text></Area>'), owner: 'claude' });
  const first = Object.fromEntries(idsIn(agent.read('Board', fileOf(data, 'Plan'))).map((x) => [x.name, x.id]));
  // Sent back with no ids at all, one box changed and one added.
  await writer.submit({ script: totem('Plan', '<Area name="Build"><Note name="Box 1">- [x] one</Note><Note name="Box 2">- [ ] two</Note></Area><Area name="Later"><Text>x</Text></Area>'), owner: 'other-agent' });
  const second = Object.fromEntries(idsIn(agent.read('Board', fileOf(data, 'Plan'))).map((x) => [x.name, x.id]));
  assert.equal(second.Build, first.Build);
  assert.equal(second['Box 1'], first['Box 1']);
  assert.equal(second.Later, first.Later);
  assert.ok(BX.test(second['Box 2']) && !Object.values(first).includes(second['Box 2']));
  // Renamed, carrying its id: the same box.
  const script = agent.scripts('Board')[0].script.replace(/name="Later"/, 'name="Someday"');
  assert.equal((await writer.submit({ script, owner: 'claude' })).status, 'written');
  const third = Object.fromEntries(idsIn(agent.read('Board', fileOf(data, 'Plan'))).map((x) => [x.name, x.id]));
  assert.equal(third.Someday, first.Later);
});

test('one box id names one box on the canvas, and a bx- id on the user\'s own canvas is refused', async (t) => {
  const { writer, agent, data } = setup(t);
  await writer.submit({ script: totem('Plan', '<Area name="Build"><Text>x</Text></Area>'), owner: 'claude' });
  const id = idsIn(agent.read('Board', fileOf(data, 'Plan')))[0].id;
  const clash = await writer.submit({ script: totem('Copy', `<Area id="${id}" name="Build"><Text>x</Text></Area>`), owner: 'claude' });
  assert.equal(clash.status, 'refused');
  assert.match(clash.result.message, new RegExp(`id ${id} is on a box of another totem`));
  const mine = await writer.submit({ script: totem('Mine', '<Area id="bx-00000000aa" name="Build"><Text>x</Text></Area>', 'Notes'), owner: 'claude' });
  assert.equal(mine.status, 'refused');
  assert.match(mine.result.message, /<Area id> is only for agent canvases/);
});

test('withBoxIds leaves a script with every id as it was, and changes nothing but the ids it adds', () => {
  const full = '<Canvas name="B"><Totem name="T"><Area id="bx-0000000001" name="A"><Text id="bx-0000000002">x</Text></Area></Totem></Canvas>';
  assert.equal(withBoxIds(full), full);
  const bare = '<Canvas name="B">\n  <Totem name="T">\n    <Area name="A"><Text>x</Text></Area>\n  </Totem>\n</Canvas>';
  const out = withBoxIds(bare);
  assert.equal(out.replace(/ id="bx-[0-9a-f]{10}"/g, ''), bare);
  assert.equal((out.match(/ id="bx-/g) || []).length, 2);
});

/* One box read and replaced on an agent canvas (t-d6b70db1e8, t-95ba95f757). */
test('<Replace> is read: one box, by id or at, with a base; refused without one, or holding two', () => {
  const p = parseScript('<Replace canvas="B" id="bx-0000000001" base="abc"><Note name="N">x</Note></Replace>');
  assert.equal(p.kind, 'replace');
  assert.equal(p.id, 'bx-0000000001');
  assert.equal(p.node.tag, 'Note');
  assert.equal(parseScript('<Replace canvas="B" at="T (totem) > A" base="abc"><Area name="A"><Text>x</Text></Area></Replace>').at, 'T (totem) > A');
  assert.throws(() => parseScript('<Replace canvas="B" id="bx-0000000001"><Note name="N">x</Note></Replace>'), /needs base/);
  assert.throws(() => parseScript('<Replace canvas="B" base="a"><Note name="N">x</Note></Replace>'), /by id="bx-\.\.\." or by at=/);
  assert.throws(() => parseScript('<Replace canvas="B" id="bx-0000000001" base="a"><Note name="N">x</Note><Note name="M">y</Note></Replace>'), /exactly one box/);
});

test('an agent reads one box with its base and sends it back changed: only that box changes, and it keeps its id', async (t) => {
  const { writer, agent, data, places } = setup(t);
  await writer.submit({ script: totem('Plan', '<Area name="Build"><Note name="Box 1">- [ ] one</Note><Note name="Box 2">- [ ] two</Note></Area><Area name="Later"><Text>x</Text></Area>'), owner: 'claude' });
  const before = agent.read('Board', fileOf(data, 'Plan'));
  const id = /<Note id="(bx-[0-9a-f]{10})" name="Box 1">/.exec(before)[1];
  const byId = agent.section('Board', { id });
  assert.equal(byId.text, `<Note id="${id}" name="Box 1">- [ ] one</Note>`);
  assert.equal(byId.base, byId.hash);
  assert.deepEqual(agent.section('Board', { at: 'Plan (totem) > Build > Box 1 (note)' }).text, byId.text);
  assert.throws(() => agent.section('Board', { id: 'bx-ffffffffff' }), /no box on Board has the id/);

  const r = await writer.submit({ script: `<Replace canvas="Board" id="${id}" base="${byId.base}"><Note name="Box 1">- [x] one\n- [ ] one more</Note></Replace>`, owner: 'small-model' });
  assert.equal(r.status, 'written', JSON.stringify(r.result));
  const after = agent.read('Board', fileOf(data, 'Plan'));
  assert.equal(after, before.replace(byId.text, `<Note id="${id}" name="Box 1">- [x] one\n- [ ] one more</Note>`));
  assert.ok(places().includes('Plan (totem) > Build > Box 1 (note)'));
  // A box inside the replacement that is new gets an id of its own.
  const build = agent.section('Board', { at: 'Plan (totem) > Build' });
  const r2 = await writer.submit({ script: `<Replace canvas="Board" at="Plan (totem) > Build" base="${build.base}">${build.text.replace('</Area>', '<Note name="Box 3">- [ ] three</Note></Area>')}</Replace>`, owner: 'small-model' });
  assert.equal(r2.status, 'written', JSON.stringify(r2.result));
  assert.match(agent.read('Board', fileOf(data, 'Plan')), /<Note id="bx-[0-9a-f]{10}" name="Box 3">/);
});

test('a <Replace> whose box changed since the read is refused with the box as it is now; a change to another box does not stop it', async (t) => {
  const { writer, agent, data } = setup(t);
  await writer.submit({ script: totem('Plan', '<Area name="Build"><Note name="Box 1">- [ ] one</Note><Note name="Box 2">- [ ] two</Note></Area>'), owner: 'claude' });
  const kept = agent.read('Board', fileOf(data, 'Plan'));
  const [one, two] = [...kept.matchAll(/<Note id="(bx-[0-9a-f]{10})"/g)].map((m) => m[1]);
  const a = agent.section('Board', { id: one });
  const b = agent.section('Board', { id: two });
  // Agent B changes Box 2 meanwhile: agent A's Box 1 still goes in.
  assert.equal((await writer.submit({ script: `<Replace canvas="Board" id="${two}" base="${b.base}"><Note name="Box 2">- [x] two</Note></Replace>`, owner: 'agent-b' })).status, 'written');
  assert.equal((await writer.submit({ script: `<Replace canvas="Board" id="${one}" base="${a.base}"><Note name="Box 1">- [x] one</Note></Replace>`, owner: 'agent-a' })).status, 'written');
  const both = agent.read('Board', fileOf(data, 'Plan'));
  assert.match(both, /- \[x\] one/);
  assert.match(both, /- \[x\] two/);
  // Agent C read Box 1 before A changed it: refused, and told what it is now.
  const late = await writer.submit({ script: `<Replace canvas="Board" id="${one}" base="${a.base}"><Note name="Box 1">- [ ] undo it</Note></Replace>`, owner: 'agent-c' });
  assert.equal(late.status, 'refused');
  assert.match(late.result.message, /changed since you read it/);
  assert.match(late.result.message, /- \[x\] one/);
  assert.equal(agent.read('Board', fileOf(data, 'Plan')), both);
});

test('a <Replace> of another kind of box, another id, or on the user\'s own canvas is refused', async (t) => {
  const { writer, agent } = setup(t);
  await writer.submit({ script: totem('Plan', '<Area name="Build"><Note name="Box 1">- [ ] one</Note></Area>'), owner: 'claude' });
  const n = agent.section('Board', { at: 'Plan (totem) > Build > Box 1' });
  const kind = await writer.submit({ script: `<Replace canvas="Board" id="${n.id}" base="${n.base}"><Area name="Box 1"><Text>x</Text></Area></Replace>`, owner: 'claude' });
  assert.match(kind.result.message, /holds a <Area>, but the box it replaces is a <Note>/);
  const other = await writer.submit({ script: `<Replace canvas="Board" id="${n.id}" base="${n.base}"><Note id="bx-00000000ff" name="Box 1">x</Note></Replace>`, owner: 'claude' });
  assert.match(other.result.message, /carries id bx-00000000ff, but it replaces/);
  const mine = await writer.submit({ script: '<Replace canvas="Notes" at="X (totem) > Y" base="abc"><Note name="Y">x</Note></Replace>', owner: 'claude' });
  assert.equal(mine.status, 'refused');
  assert.match(mine.result.message, /<Replace> is for agent canvases/);
});

/* Box locks for agents (t-22b4611c80, t-16ba607b08, t-00700a6d74). */
async function lockedPlan(t) {
  const s = setup(t);
  await s.writer.submit({ script: totem('Plan', '<Area name="Build"><Note name="Box 1">- [ ] one</Note><Note name="Box 2">- [ ] two</Note></Area><Area name="Later"><Text>x</Text></Area>'), owner: 'claude' });
  const kept = s.agent.read('Board', fileOf(s.data, 'Plan'));
  const id = (name) => new RegExp(`id="(bx-[0-9a-f]{10})" name="${name}"`).exec(kept)[1];
  const replace = (box, base, words, owner, lock = null) => s.writer.submit({ script: `<Replace canvas="Board" id="${box}" base="${base}"${lock ? ` lock="${lock}"` : ''}><Note name="${words[0]}">${words[1]}</Note></Replace>`, owner });
  return { ...s, id, replace };
}

test('a lock: the holder gets its boxes, a token and an expiry; another agent\'s write to them is refused; the holder\'s write goes in and releases it', async (t) => {
  const { agent, id, replace } = await lockedPlan(t);
  const l = agent.lock('Board', { ids: [id('Box 1')], owner: 'agent-a' });
  assert.match(l.token, /^lk-[0-9a-f]{12}$/);
  assert.equal(l.boxes[0].id, id('Box 1'));
  assert.match(l.boxes[0].text, /- \[ \] one/);
  const other = await replace(id('Box 1'), l.boxes[0].base, ['Box 1', '- [ ] mine'], 'agent-b');
  assert.equal(other.status, 'refused');
  assert.match(other.result.message, /is being edited by agent-a until \d\d:\d\d:\d\d UTC/);
  const mine = await replace(id('Box 1'), l.boxes[0].base, ['Box 1', '- [x] one'], 'agent-a', l.token);
  assert.equal(mine.status, 'written', JSON.stringify(mine.result));
  assert.equal(agent.activeLocks('Board').length, 0, 'the write released it');
});

test('a lock covers its box and what is inside it, not the boxes beside it; two locks never overlap', async (t) => {
  const { agent, writer, id, replace } = await lockedPlan(t);
  const build = agent.lock('Board', { at: 'Plan (totem) > Build', owner: 'agent-a' });
  // Beside it: free.
  const later = agent.section('Board', { id: id('Later') });
  assert.equal((await writer.submit({ script: `<Replace canvas="Board" id="${id('Later')}" base="${later.base}"><Area name="Later"><Text>y</Text></Area></Replace>`, owner: 'agent-b' })).status, 'written');
  assert.equal((await writer.submit({ script: '<Add canvas="Board" at="Plan (totem) > Later"><Text>z</Text></Add>', owner: 'agent-b' })).status, 'written');
  // Inside it, or into it: refused.
  const one = agent.section('Board', { id: id('Box 1') });
  assert.equal((await replace(id('Box 1'), one.base, ['Box 1', 'x'], 'agent-b')).status, 'refused');
  assert.equal((await writer.submit({ script: '<Add canvas="Board" at="Plan (totem) > Build"><Text>z</Text></Add>', owner: 'agent-b' })).status, 'refused');
  // A lock on a box inside it, or on the totem as a whole, is refused.
  assert.throws(() => agent.lock('Board', { ids: [id('Box 1')], owner: 'agent-b' }), /being edited by agent-a/);
  const whole = await writer.submit({ script: agent.scripts('Board')[0].script.replace('- [ ] one', '- [ ] changed'), owner: 'agent-b' });
  assert.equal(whole.status, 'refused');
  assert.match(whole.result.message, /being edited by agent-a/);
  assert.ok(agent.unlock('Board', build.token));
  assert.equal((await replace(id('Box 1'), one.base, ['Box 1', '- [x] one'], 'agent-b')).status, 'written');
});

test('a lock runs out after 5 minutes unless renewed, and a whole totem carrying its token goes in', async (t) => {
  const { agent, writer, id, replace } = await lockedPlan(t);
  let clock = Date.now();
  agent.now = () => clock;
  const l = agent.lock('Board', { ids: [id('Box 1'), id('Box 2')], owner: 'agent-a' });
  assert.equal(l.boxes.length, 2, 'a set in one request');
  clock += 4 * 60 * 1000;
  const renewed = agent.lock('Board', { token: l.token, owner: 'agent-a' });
  assert.equal(renewed.token, l.token);
  assert.ok(renewed.expires > l.expires);
  clock += 4 * 60 * 1000;
  assert.equal(agent.activeLocks('Board').length, 1, 'still held: renewed');
  // The holder's whole totem with its token: written, released, and the token never kept in the script.
  const script = agent.scripts('Board')[0].script.replace('<Totem ', `<Totem lock="${l.token}" `).replace('- [ ] two', '- [x] two');
  const w = await writer.submit({ script, owner: 'agent-a' });
  assert.equal(w.status, 'written', JSON.stringify(w.result));
  assert.doesNotMatch(agent.scripts('Board')[0].script, /lock=/);
  assert.equal(agent.activeLocks('Board').length, 0);
  // Taken again and left: after 5 minutes another agent goes ahead.
  const again = agent.lock('Board', { ids: [id('Box 1')], owner: 'agent-a' });
  clock += 5 * 60 * 1000 + 1;
  const now = agent.section('Board', { id: id('Box 1') });
  assert.equal((await replace(id('Box 1'), now.base, ['Box 1', '- [x] one'], 'agent-b')).status, 'written');
  assert.throws(() => agent.lock('Board', { token: again.token, owner: 'agent-a' }), /not a lock running/);
});

test('locking a box in a totem kept before ids gives the totem its ids first; a bad token is refused', async (t) => {
  const { writer, agent, data } = setup(t);
  await writer.submit({ script: totem('Old', '<Area name="Build"><Note name="Box 1">- [ ] one</Note></Area>'), owner: 'claude' });
  const file = path.join(data, 'agent-canvases', 'Board', fileOf(data, 'Old'));
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/ id="bx-[0-9a-f]{10}"/g, ''));
  const l = agent.lock('Board', { at: 'Old (totem) > Build > Box 1', owner: 'agent-a' });
  assert.match(l.boxes[0].id, /^bx-[0-9a-f]{10}$/);
  assert.match(fs.readFileSync(file, 'utf8'), /<Area id="bx-[0-9a-f]{10}" name="Build">/);
  assert.throws(() => parseScript(`<Replace canvas="Board" id="${l.boxes[0].id}" base="x" lock="key"><Note name="Box 1">x</Note></Replace>`), /is not a lock token/);
});

/* Edit and Remove by lasting box id on agent canvases, and whole totems that would drop a box (t-6168aa7aed, t-a19b148b6b). */
async function editPlan(t) {
  const s = setup(t);
  const plan = totem('Plan', '<Area name="Build"><Note name="Todo">- [ ] one\n- [ ] two</Note><Note name="Done">- [x] zero</Note><ProgressBarLink>Todo</ProgressBarLink></Area><Area name="Later"><Text>x</Text></Area><Link from="Build" to="Later"/>');
  assert.equal((await s.writer.submit({ script: plan, owner: 'claude' })).status, 'written');
  const id = (name) => new RegExp(`id="(bx-[0-9a-f]{10})" name="${name}"`).exec(s.agent.read('Board', fileOf(s.data, 'Plan')))[1];
  return { ...s, id, kept: () => s.agent.read('Board', fileOf(s.data, 'Plan')) };
}

test('<Edit id> changes a note\'s words, or renames a box, and links and bars follow the new name; nothing else changes', async (t) => {
  const { writer, id, kept, places } = await editPlan(t);
  const before = kept();
  const w = await writer.submit({ script: `<Canvas name="Board"><Edit id="${id('Todo')}">- [x] one\n- [ ] two &amp; more</Edit></Canvas>`, owner: 'small-model' });
  assert.equal(w.status, 'written', JSON.stringify(w.result));
  assert.equal(kept(), before.replace('- [ ] one\n- [ ] two', '- [x] one\n- [ ] two &amp; more'));
  const build = id('Build'), todo = id('Todo');
  assert.equal((await writer.submit({ script: `<Canvas name="Board"><Edit id="${build}" name="Building"/><Edit id="${todo}" name="To do"/></Canvas>`, owner: 'small-model' })).status, 'written');
  const after = kept();
  assert.match(after, new RegExp(`<Area id="${build}" name="Building">`));
  assert.match(after, /<Link from="Building" to="Later"\/>/);
  assert.match(after, /<ProgressBarLink>To do<\/ProgressBarLink>/);
  assert.ok(places().includes('Plan (totem) > Building > To do (note)'));
});

test('<Remove id> takes a box with all inside it, and the links and bars aimed at what goes', async (t) => {
  const { writer, id, kept, places } = await editPlan(t);
  const later = id('Later');
  assert.equal((await writer.submit({ script: `<Canvas name="Board"><Remove id="${id('Todo')}"/></Canvas>`, owner: 'claude' })).status, 'written');
  const one = kept();
  assert.doesNotMatch(one, /name="Todo"/);
  assert.doesNotMatch(one, /ProgressBarLink/, 'the bar aimed at it went with it');
  assert.match(one, /<Link from="Build" to="Later"\/>/, 'a link between boxes that stay, stays');
  assert.equal((await writer.submit({ script: `<Canvas name="Board"><Remove id="${id('Build')}"/></Canvas>`, owner: 'claude' })).status, 'written');
  const two = kept();
  assert.doesNotMatch(two, /name="Build"|name="Done"|<Link/);
  assert.match(two, new RegExp(`<Area id="${later}" name="Later">`), 'the box beside it keeps its id');
  assert.ok(!places().some((p) => p.includes('Build')));
});

test('Edit and Remove refuse what they cannot do: words for an area, a drop\'s words, an id nowhere, a box another agent has locked', async (t) => {
  const { writer, agent, id } = await editPlan(t);
  const words = await writer.submit({ script: `<Canvas name="Board"><Edit id="${id('Build')}">words</Edit></Canvas>`, owner: 'claude' });
  assert.match(words.result.message, /holds no words of its own/);
  const nowhere = await writer.submit({ script: '<Canvas name="Board"><Remove id="bx-ffffffffff"/></Canvas>', owner: 'claude' });
  assert.match(nowhere.result.message, /no box on Board has the id bx-ffffffffff/);
  agent.lock('Board', { ids: [id('Later')], owner: 'agent-a' });
  const held = await writer.submit({ script: `<Canvas name="Board"><Remove id="${id('Later')}"/></Canvas>`, owner: 'agent-b' });
  assert.match(held.result.message, /being edited by agent-a/);
});

test('a whole totem sent back without a box is refused, naming it; with every id kept, or the box removed on purpose, it goes in', async (t) => {
  const { writer, agent, id } = await editPlan(t);
  const whole = agent.scripts('Board')[0].script;
  const dropped = await writer.submit({ script: whole.replace(/<Area id="bx-[0-9a-f]{10}" name="Later"><Text id="bx-[0-9a-f]{10}">x<\/Text><\/Area>/, '').replace(/<Link from="Build" to="Later"\/>/, ''), owner: 'small-model' });
  assert.equal(dropped.status, 'refused');
  assert.match(dropped.result.message, /this would take 2 boxes off Plan: "Later" \(bx-[0-9a-f]{10}\), "a text in later"/);
  assert.match(dropped.result.message, /send <Remove id="\.\.\."> instead/);
  // Without ids at all, by their addresses, nothing is lost: it goes in.
  assert.equal((await writer.submit({ script: whole.replace(/ id="bx-[0-9a-f]{10}"/g, '').replace('- [x] zero', '- [x] zero!'), owner: 'small-model' })).status, 'written');
  assert.equal((await writer.submit({ script: `<Canvas name="Board"><Remove id="${id('Later')}"/></Canvas>`, owner: 'claude' })).status, 'written');
});

