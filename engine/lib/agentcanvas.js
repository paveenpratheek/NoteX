/* Agent canvases: a canvas the user assigned to the agent in CanvasX, which
 * marks it with an agent.json in its folder (t-52f040cf72). There the totem
 * scripts are the true version and the canvas is drawn from them
 * (t-adc937459a):
 *
 *   <data>/agent-canvases/<canvas>/<totem>.<hash>.totem   the script now
 *   <data>/agent-canvases/<canvas>/versions/<totem>.<hash>/<time>.totem
 *   <data>/agent-canvases/<canvas>/good/<totem>.<hash>.totem   last that drew
 *   <data>/agent-canvases/<canvas>/layout.json   order, owners, pinned places
 *   (t-3011840b7e)
 *
 * An agent changes an agent canvas only by sending a whole <Totem> script,
 * which replaces the totem of that name, and only if it draws (t-c42859ce48);
 * or an <Add at>, which NoteX puts into the totem's kept script and draws
 * as that whole script (t-3425488a33).
 * Each totem has a lasting id, tm-<10 hex>, which every script NoteX keeps
 * and shows carries as <Totem id="...">: a script with it replaces that
 * totem, so a new name renames it in the same file. A new totem's file is
 * named from its id; one made before ids keeps its file (t-a484b5d0de,
 * t-8464839f1d, t-1e19478c43).
 * Every render rebuilds the canvas's content from all its scripts in order,
 * each totem moved to its pinned place and pushed right only when it would
 * come within 800 px of one drawn before it (t-0b88e8ea91). A script that no
 * longer draws is drawn from its good version, or left out (t-b3ec8c9410).
 * Items got new ids on every render (t-d823364b84); now every box, note,
 * scroll box, text and sub-totem keeps a lasting bx- id, written into its
 * totem's script when NoteX saves it and used on the canvas (t-992fe0054e).
 *
 * A script names what the user dropped with drop="d-...", and takes it from
 * bronze - only on the canvas the user chose for it (t-2fa309e6c8).
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseScript, ScriptError, LIMITS, unlabel, BOX_ID, BOX_ID_TAGS, escapeText, escapeAttr } from './script.js';
import { layoutTotem, Refusal, move, newIds, emitLateWires } from './layout.js';
import { visualBox } from './measure.js';
import { bboxDistance } from './geometry.js';
import { magneticTotems, FIELD, CHAIN } from './rules.js';
import { FabricError } from './fabric.js';
import { BronzeError } from './bronze.js';
import { replaySteps } from './history.js';
import { CANVAS_ID, newCanvasId, fileIds } from './fileref.js';

export const isAgentCanvas = (dir) => fs.existsSync(path.join(dir, 'agent.json'));

/* How far apart totems stay on an agent canvas: past CanvasX's grouping
 * reach - 500 round a totem's marker and 300 between items - with 400 to
 * spare, so no two totems' fields touch (t-7cf455550f, t-5c984630aa). */
export const TOTEM_GAP = FIELD + CHAIN + 400;
const SPACING_ROUNDS = 20;

/* The places in a kept totem script an <Add> can go into, each with its
 * address as NoteX writes it: the totem, its sub-totems, its areas and a
 * scroll box's pages. */
const TARGETS = ['Totem', 'SubTotem', 'Area', 'Page'];
function placesIn(totem) {
  const out = [];
  const visit = (node, labels) => {
    if (TARGETS.includes(node.tag)) out.push({ node, labels });
    let page = 0;
    for (const c of node.children || []) {
      if (c.tag === 'Page') { visit(c, [...labels, `Page ${++page}`]); continue; }
      if (c.tag === 'SubTotem') { visit(c, [...labels, `${c.attrs.name} (sub-totem)`]); continue; }
      if (c.tag === 'Area') { visit(c, [...labels, c.attrs.name]); continue; }
      if (c.tag === 'ScrollBox') { visit(c, [...labels, `${c.attrs.name} (scroll box)`]); continue; }
      if (c.tag === 'Row' || c.tag === 'Column') visit(c, labels);
    }
  };
  visit(totem, [`${totem.attrs.name} (totem)`]);
  return out;
}
const addressKey = (labels) => labels.map((s) => norm(unlabel(s))).join(' > ');

/* An <Add at> put into a totem's kept script (t-3425488a33): what the Add
 * holds, exactly as written, goes just before the closing tag of the place
 * its address names, and every other character of the script stays as it
 * was. The result is checked as a whole totem script; a Refusal says why
 * it cannot go in. */
export function addInto(script, addSrc) {
  const add = parseScript(addSrc);
  if (add.kind !== 'add') throw new Refusal('only an <Add> goes into a kept totem script.');
  const kept = parseScript(script);
  if (kept.kind !== 'totem') throw new Refusal('the kept script is not a totem script.');
  const want = addressKey(add.at.split('>'));
  const places = placesIn(kept.totem);
  const hit = places.filter((p) => addressKey(p.labels) === want);
  if (hit.length !== 1) {
    const some = places.slice(0, 12).map((p) => `"${p.labels.join(' > ')}"`).join(', ');
    throw new Refusal(hit.length
      ? `"${add.at}" names ${hit.length} places in ${kept.totem.attrs.name} - two boxes there share that path, so send the whole <Totem> script instead.`
      : `"${add.at}" names no place in ${kept.totem.attrs.name}'s script. An <Add> on an agent canvas goes into the totem, a sub-totem, an area or a page, named by its full address: ${some}${places.length > 12 ? ', ...' : ''}.`);
  }
  const target = hit[0].node;
  const body = addSrc.slice(add.node.openEnd, add.node.closeStart).replace(/^[ \t]*\r?\n/, '').replace(/\s+$/, '');
  let merged;
  if (target.selfClose) {
    const open = script.slice(target.start, target.openEnd).replace(/\s*\/>$/, '>');
    merged = `${script.slice(0, target.start)}${open}\n${body}\n</${target.tag}>${script.slice(target.openEnd)}`;
  } else {
    const lineStart = script.lastIndexOf('\n', target.closeStart - 1) + 1;
    const ownLine = !script.slice(lineStart, target.closeStart).trim();
    merged = ownLine
      ? `${script.slice(0, lineStart)}${body}\n${script.slice(lineStart)}`
      : `${script.slice(0, target.closeStart)}${body}${script.slice(target.closeStart)}`;
  }
  let parsed;
  try { parsed = parseScript(merged); } catch (e) {
    if (e instanceof ScriptError) throw new Refusal(`with the <Add> put into ${kept.totem.attrs.name}'s script${e.line ? ` (line ${e.line} there)` : ''}: ${e.message}`);
    throw e;
  }
  return { script: merged, parsed, totem: kept.totem.attrs.name };
}

/* Each box's address in a totem script, as NoteX writes places, for
 * keeping a box's id when a script comes back without it; a text, which
 * has no name, by its place among its box's texts. */
function boxAddresses(totem) {
  const out = [];
  const visit = (node, labels) => {
    let page = 0, text = 0;
    for (const c of node.children || []) {
      if (c.tag === 'Page') { visit(c, [...labels, `Page ${++page}`]); continue; }
      if (c.tag === 'Row' || c.tag === 'Column') { visit(c, labels); continue; }
      if (!BOX_ID_TAGS.has(c.tag)) continue;
      const label = c.tag === 'Text' ? `#text ${++text}`
        : `${c.attrs.name}${{ SubTotem: ' (sub-totem)', Note: ' (note)', ScrollBox: ' (scroll box)' }[c.tag] || ''}`;
      const here = [...labels, label];
      out.push({ node: c, key: here.map(norm).join(' > ') });
      visit(c, here);
    }
  };
  visit(totem, []);
  return out;
}
const newBoxId = () => `bx-${crypto.randomBytes(5).toString('hex')}`;

/* A totem script about to be kept, with a lasting id on every box
 * (t-992fe0054e): one it already carries stays; one sent without its id
 * takes the id the box at the same address had in the totem's previous
 * script; any other gets a new one. Ids go in as id="..." after the tag's
 * name, and nothing else in the script changes. */
export function withBoxIds(text, previous = null) {
  const parsed = parseScript(text);
  if (parsed.kind !== 'totem') return text;
  const boxes = boxAddresses(parsed.totem);
  const used = new Set(boxes.map((b) => b.node.attrs.id).filter(Boolean));
  const had = new Map();
  if (previous) {
    try {
      const was = parseScript(previous);
      if (was.kind === 'totem') for (const b of boxAddresses(was.totem)) if (b.node.attrs.id && BOX_ID.test(b.node.attrs.id)) had.set(b.key, b.node.attrs.id);
    } catch (_) { /* a previous script that no longer parses gives no ids */ }
  }
  const inserts = [];
  for (const b of boxes) {
    if (b.node.attrs.id) continue;
    let id = had.get(b.key);
    if (!id || used.has(id)) { do id = newBoxId(); while (used.has(id)); }
    used.add(id);
    b.node.attrs.id = id;
    inserts.push({ at: b.node.start + 1 + b.node.tag.length, id });
  }
  let out = text;
  for (const { at, id } of inserts.sort((a, b) => b.at - a.at)) out = `${out.slice(0, at)} id="${id}"${out.slice(at)}`;
  return out;
}

/* One box in a totem script, by its bx- id or by its address below the
 * totem, with its exact text in the script (t-d6b70db1e8). null when
 * nothing fits; { many } when an address fits more than one. */
const unlabelled = (key) => key.split(' > ').map((s) => norm(unlabel(s))).join(' > ');
export function boxIn(script, { id = null, at = null } = {}) {
  const parsed = parseScript(script);
  if (parsed.kind !== 'totem') return null;
  const boxes = boxAddresses(parsed.totem);
  let hit;
  if (id) hit = boxes.find((b) => b.node.attrs.id === id);
  else {
    const want = String(at).split('>').slice(1).map((s) => norm(unlabel(s))).filter(Boolean).join(' > ');
    const fits = boxes.filter((b) => unlabelled(b.key) === want);
    if (fits.length > 1) return { many: fits.length };
    hit = fits[0];
  }
  if (!hit) return null;
  const n = hit.node;
  const end = n.closeEnd ?? n.openEnd;
  return { node: n, start: n.start, end, text: script.slice(n.start, end), id: n.attrs.id || null, totem: parsed.totem.attrs.name };
}

/* Every box with an id in a totem script, with its text - which holds
 * everything inside it - for telling which boxes a write changes
 * (t-22b4611c80). */
export function boxTexts(script) {
  const out = new Map();
  if (script == null) return out;
  let parsed;
  try { parsed = parseScript(script); } catch (_) { return out; }
  if (parsed.kind !== 'totem') return out;
  for (const b of boxAddresses(parsed.totem)) {
    const n = b.node;
    if (n.attrs.id) out.set(n.attrs.id, script.slice(n.start, n.closeEnd ?? n.openEnd));
  }
  return out;
}

/* What each box with an id is called, for saying which boxes a write
 * would lose. */
function boxNames(script) {
  const out = new Map();
  try {
    const parsed = parseScript(script);
    if (parsed.kind === 'totem') for (const b of boxAddresses(parsed.totem)) if (b.node.attrs.id) out.set(b.node.attrs.id, b.node.attrs.name || `a text in ${b.key.split(' > ').slice(-2, -1)[0] || parsed.totem.attrs.name}`);
  } catch (_) { /* nothing to name */ }
  return out;
}

/* Parts of a script cut out, each with the line it stood on when nothing
 * else is on that line; parts inside another part go with it. */
function cutSpans(text, spans) {
  const sorted = spans.slice().sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const outer = [];
  for (const s of sorted) if (!outer.some((o) => s[0] >= o[0] && s[1] <= o[1])) outer.push(s);
  let out = text;
  for (let [s, e] of outer.sort((a, b) => b[0] - a[0])) {
    const ls = out.lastIndexOf('\n', s - 1) + 1;
    const le = out.indexOf('\n', e);
    const lineEnd = le < 0 ? out.length : le;
    if (!out.slice(ls, s).trim() && !out.slice(e, lineEnd).trim()) { s = ls; e = le < 0 ? lineEnd : le + 1; }
    out = `${out.slice(0, s)}${out.slice(e)}`;
  }
  return out;
}

/* <Edit id> and <Remove id> on a kept totem script, by lasting box id
 * (t-6168aa7aed): an Edit changes a note's or text's words or renames a
 * box, carrying a new name into the links and progress bars that name it
 * in this totem; a Remove cuts the box, all inside it, and the links and
 * bars aimed at what goes. Nothing else in the script changes. */
export function editById(script, edits) {
  let text = script;
  const end = (n) => n.closeEnd ?? n.openEnd;
  for (const e of edits) {
    const parsed = parseScript(text);
    if (parsed.kind !== 'totem') throw new Refusal('the kept script is not a totem script.');
    const nodes = [];
    const walk = (n) => { for (const c of n.children || []) { nodes.push(c); walk(c); } };
    walk(parsed.totem);
    const target = nodes.find((n) => BOX_ID_TAGS.has(n.tag) && n.attrs.id === e.attrs.id);
    if (!target) throw new Refusal(`no box in ${parsed.totem.attrs.name} has the id ${e.attrs.id}.`);
    const inside = new Set([target]);
    const mark = (n) => { for (const c of n.children || []) { inside.add(c); mark(c); } };
    mark(target);
    const wires = nodes.filter((n) => (n.tag === 'Link' || n.tag === 'Line') && n.ends);
    const bars = nodes.filter((n) => n.tag === 'ProgressBarLink' && n.note);
    if (e.tag === 'Remove') {
      const spans = [[target.start, end(target)]];
      for (const w of wires) if (inside.has(w.ends.from) || inside.has(w.ends.to)) spans.push([w.start, end(w)]);
      for (const b of bars) if (inside.has(b.note)) spans.push([b.start, end(b)]);
      text = cutSpans(text, spans);
      continue;
    }
    const swaps = []; // [start, end, new text]
    const name = e.attrs.name;
    if (name !== undefined) {
      if (!target.attrs.name) throw new Refusal(`<${target.tag}> ${e.attrs.id} has no name to change.`);
      const open = text.slice(target.start, target.openEnd);
      swaps.push([target.start, target.openEnd, open.replace(/\sname="[^"]*"/, ` name="${escapeAttr(name)}"`)]);
      // Links and bars in this totem that name the box, or a box inside it, follow the new name.
      const old = norm(target.attrs.name);
      const rename = (v) => v.split('>').map((seg) => (norm(seg) === old || norm(unlabel(seg)) === old ? ` ${name} `.replace(/^ /, seg.startsWith(' ') ? ' ' : '').replace(/ $/, seg.endsWith(' ') ? ' ' : '') : seg)).join('>');
      for (const w of wires) {
        if (inside.has(w) || !(inside.has(w.ends.from) || inside.has(w.ends.to))) continue;
        let tag = text.slice(w.start, w.openEnd);
        for (const k of ['from', 'to']) tag = tag.replace(new RegExp(`\\s${k}="([^"]*)"`), (m, v) => ` ${k}="${escapeAttr(rename(v.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&amp;/g, '&')))}"`);
        swaps.push([w.start, w.openEnd, tag]);
      }
      for (const b of bars) {
        if (inside.has(b) || !inside.has(b.note)) continue;
        swaps.push([b.openEnd, b.closeStart, escapeText(rename(b.text))]);
      }
    }
    if (e.text && e.text.trim()) {
      if (target.tag !== 'Note' && target.tag !== 'Text') throw new Refusal(`<${target.tag}> ${e.attrs.id} holds no words of its own - edit a note or text inside it.`);
      if (target.selfClose || target.attrs.drop) throw new Refusal(`${e.attrs.id} takes its words from a drop - its words cannot be edited.`);
      swaps.push([target.openEnd, target.closeStart, escapeText(e.text)]);
    }
    for (const [s, en, rep] of swaps.sort((a, b) => b[0] - a[0])) text = `${text.slice(0, s)}${rep}${text.slice(en)}`;
  }
  try { parseScript(text); } catch (err) {
    if (err instanceof ScriptError) throw new Refusal(`with the edit made, the totem's script ${err.line ? `(line ${err.line} there) ` : ''}would not read: ${err.message}`);
    throw err;
  }
  return text;
}

/* A lock is a lease of 5 minutes, renewed by asking again (t-16ba607b08). */
export const LEASE_MS = 5 * 60 * 1000;
export const LOCK_TOKEN = /^lk-[0-9a-f]{12}$/;
const newLockToken = () => `lk-${crypto.randomBytes(6).toString('hex')}`;
const utc = (ms) => `${new Date(ms).toISOString().slice(11, 19)} UTC`;

/* A box's base: what it was when read - a hash of its text, and the
 * history's commit where one is kept (t-d6b70db1e8). */
export const boxHash = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 12);

/* Where a script puts each drop it names, as NoteX addresses places: a
 * note's own address, or the box holding a text or file (t-b404914d8f). */
const LABEL = { Note: ' (note)', ScrollBox: ' (scroll box)' };
export function dropAddresses(parsed) {
  const out = [];
  const visit = (node, labels) => {
    let page = 0;
    for (const c of node.children || []) {
      if (c.tag === 'Page') { visit(c, [...labels, `Page ${++page}`]); continue; }
      if (c.tag === 'SubTotem') { visit(c, [...labels, `${c.attrs.name} (sub-totem)`]); continue; }
      const here = ['Area', 'Note', 'ScrollBox'].includes(c.tag) ? [...labels, c.attrs.name + (LABEL[c.tag] || '')] : labels;
      if (c.attrs && c.attrs.drop) out.push({ id: c.attrs.drop, address: (c.tag === 'Note' ? here : labels).join(' > ') });
      visit(c, here);
    }
  };
  visit(parsed.totem, [`${parsed.totem.attrs.name} (totem)`]);
  return out;
}

const CONTENT = ['drawings', 'areas', 'files', 'links', 'totems', 'tables'];
const KIND = { areas: 'area', drawings: 'drawing', files: 'file' };
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
const union = (bs) => bs.filter(Boolean).reduce((u, b) => (u ? { minX: Math.min(u.minX, b.minX), minY: Math.min(u.minY, b.minY), maxX: Math.max(u.maxX, b.maxX), maxY: Math.max(u.maxY, b.maxY) } : { ...b }), null);

/* A script with a forgotten drop taken out: the empty tag that names it, and
 * any Line or Link to the note it was (t-985017e732). Attribute values may
 * hold '>' (a wire's path), so tags are matched attribute by attribute. */
const ATTRS = '(?:[^>"]|"[^"]*")*';
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function withoutDrop(text, id) {
  const notes = [];
  const tag = new RegExp(`<(Note|Text|File)\\b(${ATTRS})\\bdrop="${reEsc(id)}"(${ATTRS})(?:/>|>\\s*</\\1\\s*>)`, 'gi');
  let out = text.replace(tag, (m, t, a, b) => {
    const name = /\bname="([^"]*)"/.exec(a + b);
    if (/^note$/i.test(t) && name) notes.push(name[1]);
    return '';
  });
  for (const n of notes) {
    const wire = new RegExp(`<(Line|Link)\\b${ATTRS}\\b(?:from|to)="(?:[^"]*>\\s*)?${reEsc(n)}"${ATTRS}(?:/>|>\\s*</\\1\\s*>)`, 'gi');
    out = out.replace(wire, '');
  }
  return out;
}

/* A totem's lasting id, set when it is made (t-a484b5d0de). One made before
 * ids has one worked out from its file name, the same at every read, so its
 * file never moves (t-1e19478c43). */
export const TOTEM_ID = /^tm-[0-9a-f]{10}$/;
export const newTotemId = () => `tm-${crypto.randomBytes(5).toString('hex')}`;
export const totemId = (t) => (t.id && TOTEM_ID.test(t.id) ? t.id : `tm-${crypto.createHash('sha1').update(String(t.file)).digest('hex').slice(0, 10)}`);

/* The script with its totem's id on the <Totem> tag, in place of any other
 * (t-8464839f1d): the name stays a line inside the script, and the id says
 * which totem it is. */
export function withId(text, id) {
  if (text == null) return text;
  return String(text).replace(/<Totem\b((?:[^>"]|"[^"]*")*?)(\/?)>/, (m, attrs, slash) => `<Totem id="${id}"${attrs.replace(/\s+id="[^"]*"/, '')}${slash}>`);
}

/* A totem's file before ids: its name made safe, with a hash so two names
 * that make the same safe name stay apart. Totems made since are named
 * from their id. */
export function scriptFile(name) {
  const safe = String(name).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || 'totem';
  return `${safe}.${crypto.createHash('sha1').update(norm(name)).digest('hex').slice(0, 8)}.totem`;
}

export class AgentCanvases {
  constructor({ dataDir, writer, bronze, log = () => {}, now = Date.now }) {
    Object.assign(this, { writer, bronze, log, now });
    this.root = path.join(dataDir, 'agent-canvases');
    this.onRendered = null; // told the canvas's name after each render
    this.history = null; // the canvases' history, where the user keeps one (t-732b681a32)
    this.locks = new Map(); // token -> { canvas, owner, ids, expires }: boxes agents are editing, in memory only (t-22b4611c80, t-16ba607b08)
  }

  /* ---------------------------------------------------------------- locks */

  /* The locks still running on a canvas; the rest are let go. */
  activeLocks(canvas = null) {
    const now = this.now();
    for (const [token, l] of this.locks) if (l.expires <= now) this.locks.delete(token);
    return [...this.locks.entries()].filter(([, l]) => !canvas || l.canvas === canvas).map(([token, l]) => ({ token, ...l }));
  }

  /* What a box is inside, and what is inside it, by id - across the canvas. */
  boxFamily(canvas) {
    const up = new Map();
    for (const t of this.layout(canvas).totems) {
      const text = this.read(canvas, t.file);
      if (text == null) continue;
      let parsed;
      try { parsed = parseScript(text); } catch (_) { continue; }
      if (parsed.kind !== 'totem') continue;
      const visit = (node, chain) => {
        for (const c of node.children || []) {
          const id = BOX_ID_TAGS.has(c.tag) ? c.attrs.id : null;
          if (id) up.set(id, chain);
          visit(c, id ? [...chain, id] : chain);
        }
      };
      visit(parsed.totem, []);
    }
    const reach = (id) => {
      const out = new Set([id, ...(up.get(id) || [])]);
      for (const [other, chain] of up) if (chain.includes(id)) out.add(other);
      return out;
    };
    return { known: (id) => up.has(id), reach };
  }

  /* A totem's boxes given their lasting ids, saved by NoteX, when its
   * script has none yet - so they can be locked now (t-00700a6d74). */
  ensureIds(canvas, totemName) {
    const t = this.layout(canvas).totems.find((x) => norm(x.name) === norm(totemName));
    if (!t) return false;
    const kept = this.read(canvas, t.file);
    if (kept == null) return false;
    const withIds = withBoxIds(kept, kept);
    if (withIds === kept) return false;
    const r = this.render(canvas, { override: { name: t.name, id: t.id, script: withIds, owner: 'NoteX' } });
    return r !== null;
  }

  /* Lock boxes for one agent: by ids, or one box by an address; or renew
   * a lock it holds by its token. A box can be locked only when neither it,
   * anything inside it, nor a box holding it is another agent's to edit
   * (t-22b4611c80). The boxes come back as their scripts hold them. */
  lock(canvas, { ids = null, at = null, owner, token = null } = {}) {
    if (!isAgentCanvas(this.writer.canvasDir(canvas))) throw new Refusal(`${canvas} is not an agent canvas - locks are for boxes on agent canvases.`);
    const live = this.activeLocks(canvas);
    let want = Array.isArray(ids) ? ids.filter(Boolean) : [];
    if (token) {
      const mine = live.find((l) => l.token === token);
      if (!mine) throw new Refusal(`${token} is not a lock running on ${canvas} - it ran out or was released. Lock the boxes again.`);
      want = [...mine.ids];
    } else if (!want.length && at) {
      let b = this.section(canvas, { at });
      if (!b.id && this.ensureIds(canvas, b.totemName)) b = this.section(canvas, { at });
      if (!b.id) throw new Refusal(`"${at}" has no lasting id yet.`);
      want = [b.id];
    }
    if (!want.length) throw new Refusal('name the boxes to lock, by id or by an address below the totem.');
    const boxes = want.map((id) => this.section(canvas, { id }));
    const family = this.boxFamily(canvas);
    const reach = new Set(want.flatMap((id) => [...family.reach(id)]));
    for (const l of live) {
      if (l.token === token) continue;
      const clash = [...l.ids].find((id) => reach.has(id));
      if (clash) throw new Refusal(`box ${clash} on ${canvas} is being edited by ${l.owner} until ${utc(l.expires)} - lock it after that, or lock another box.`);
    }
    const expires = this.now() + LEASE_MS;
    const t = token || newLockToken();
    this.locks.set(t, { canvas, owner, ids: new Set(want), expires });
    return { token: t, expires, boxes: boxes.map((b) => ({ id: b.id, totem: b.totemName, text: b.text, base: b.base })) };
  }

  unlock(canvas, token) {
    const l = this.locks.get(token);
    if (!l || l.canvas !== canvas) return false;
    this.locks.delete(token);
    return true;
  }

  /* A write that would change a box another agent has locked, or null:
   * the boxes whose text - with everything inside it - differs between the
   * kept script and the one about to be kept (t-22b4611c80). */
  lockClash(canvas, kept, next, token) {
    const live = this.activeLocks(canvas).filter((l) => l.token !== token);
    if (!live.length || kept == null) return null;
    const was = boxTexts(kept), now = boxTexts(next);
    for (const l of live) {
      for (const id of l.ids) if (was.has(id) && was.get(id) !== now.get(id)) return { id, ...l };
    }
    return null;
  }

  /* Every drop on the canvas now, with its address. */
  placedDrops(canvas) { return this.layout(canvas).totems.flatMap((t) => t.drops || []); }

  /* ------------------------------------------------------------ activity */

  /* What happened to an agent canvas, one line each, for the Agent
   * canvases view (t-16d16a4f85); the newest 500 are kept. */
  note(canvas, what, detail = {}) {
    const file = path.join(this.dir(canvas), 'activity.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ at: new Date(this.now()).toISOString(), what, ...detail }) + '\n');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    if (lines.length > 1000) fs.writeFileSync(file, lines.slice(-500).join('\n') + '\n');
  }

  activity(canvas, n = 50) {
    let lines = [];
    try { lines = fs.readFileSync(path.join(this.dir(canvas), 'activity.jsonl'), 'utf8').split('\n').filter(Boolean); } catch (_) { /* none yet */ }
    return lines.slice(-n).reverse().map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
  }

  /* The conversation with the agent about the canvas, from CanvasX's chat
   * or NoteX's page: kept whole, oldest first (t-2ffa1ff1de). */
  say(canvas, turn) {
    const file = path.join(this.dir(canvas), 'chat.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const entry = { at: new Date(this.now()).toISOString(), ...turn };
    fs.appendFileSync(file, JSON.stringify(entry) + '\n');
    return entry;
  }

  chat(canvas, n = 100) {
    let lines = [];
    try { lines = fs.readFileSync(path.join(this.dir(canvas), 'chat.jsonl'), 'utf8').split('\n').filter(Boolean); } catch (_) { /* none yet */ }
    return lines.slice(-n).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
  }

  lastRender(canvas) {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir(canvas), 'last-render.json'), 'utf8')); } catch (_) { return null; }
  }

  /* Each totem's script with what the view shows of it: owner, versions
   * kept, what the last render drew it from, its errors, its drops. */
  totems(canvas) {
    const last = this.lastRender(canvas);
    return this.layout(canvas).totems.map((t) => {
      let versions = 0;
      try { versions = fs.readdirSync(path.join(this.dir(canvas), 'versions', t.file.replace(/\.totem$/, ''))).length; } catch (_) { /* none */ }
      const r = last && last.totems.find((x) => x.totem === t.name);
      return { id: t.id, name: t.name, owner: t.owner || null, script: withId(this.read(canvas, t.file), t.id), versions, good: this.read(canvas, t.file, 'good') !== null,
        drawn: r ? r.drawn : null, errors: r ? r.errors : [], drops: (t.drops || []).length };
    });
  }

  /* --------------------------------------------------------- assignment */

  /* The user assigns a canvas to the agent from NoteX, as from CanvasX: only
   * an empty one, and not while CanvasX has it open - it learns of
   * agent.json only when it opens a canvas (t-d798b625e5). */
  assign(canvas, on) {
    const dir = this.writer.canvasDir(canvas);
    const file = path.join(dir, 'fabric.json');
    if (!fs.existsSync(file)) throw new Refusal(`No canvas ${canvas} in the workspace.`);
    if (!on) {
      if (!isAgentCanvas(dir)) return false;
      fs.rmSync(path.join(dir, 'agent.json'));
      this.note(canvas, 'taken back');
      return true;
    }
    if (isAgentCanvas(dir)) return false;
    if (this.writer.isOpen(dir)) throw new Refusal(`${canvas} is open in CanvasX - close it there first, so CanvasX does not keep saving it.`);
    let empty = false;
    try {
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      const d = s.data ? s.data : s;
      empty = ['drawings', 'areas', 'files', 'links', 'totems', 'tables', 'sidebarWidgets'].every((k) => !(d[k] && d[k].length));
    } catch (_) { /* unreadable is not known to be empty */ }
    if (!empty) throw new Refusal(`${canvas} already holds items, so it cannot be assigned to the agent: NoteX would draw over them from the agent's scripts. Create a new canvas in CanvasX for the agent instead.`);
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({ assignedAt: new Date(this.now()).toISOString(), by: 'NoteX' }, null, 2));
    this.note(canvas, 'assigned');
    return true;
  }

  /* A new canvas the user's message asked the agent for: an empty canvas
   * marked for the agent from the start, so it never held anything of the
   * user's (t-8c4e28b7b4, t-52f040cf72). */
  create(canvas, detail = {}) {
    const dir = this.writer.canvasDir(canvas);
    if (fs.existsSync(dir)) throw new Refusal(`${canvas} is already in the workspace.`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'fabric.json'), JSON.stringify({ areas: [], drawings: [], files: [], links: [], totems: [] }));
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({ assignedAt: new Date(this.now()).toISOString(), by: 'NoteX placer' }, null, 2));
    this.note(canvas, 'created', detail);
    return dir;
  }

  /* A forgotten drop out of every script that names it, now and its good
   * copy; earlier versions keep only its id and stay as they are
   * (t-983bfb918b). The totems changed, by name. */
  removeDrop(canvas, id) {
    const changed = [];
    for (const t of this.layout(canvas).totems) {
      for (const which of ['current', 'good']) {
        const text = this.read(canvas, t.file, which);
        if (text == null || !text.includes(`drop="${id}"`)) continue;
        fs.writeFileSync(path.join(this.dir(canvas), which === 'good' ? 'good' : '', t.file), withoutDrop(text, id));
        if (!changed.includes(t.name)) changed.push(t.name);
      }
    }
    return changed;
  }

  dir(canvas) { return path.join(this.root, canvas); }

  layout(canvas) {
    let l;
    try { l = JSON.parse(fs.readFileSync(path.join(this.dir(canvas), 'layout.json'), 'utf8')); } catch (_) { return { totems: [] }; }
    return { ...l, totems: (l.totems || []).map((t) => ({ ...t, id: totemId(t) })) };
  }

  read(canvas, file, which = 'current') {
    try { return fs.readFileSync(path.join(this.dir(canvas), which === 'good' ? 'good' : '', file), 'utf8'); } catch (_) { return null; }
  }

  /* Every totem's script file now, as the history keeps it. */
  snapshot(canvas) {
    return this.layout(canvas).totems.map((t) => ({ id: t.id, name: t.name, file: t.file, owner: t.owner || null, script: this.read(canvas, t.file) }));
  }

  /* What the canvas was at each write NoteX kept before its history was
   * switched on, oldest first (t-9dbb490caa). */
  replay(canvas) {
    let activity = [];
    try { activity = fs.readFileSync(path.join(this.dir(canvas), 'activity.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean); } catch (_) { /* none */ }
    let assignedAt = null;
    try { assignedAt = JSON.parse(fs.readFileSync(path.join(this.writer.canvasDir(canvas), 'agent.json'), 'utf8')).assignedAt || null; } catch (_) { /* not known */ }
    const first = activity.find((a) => a.what === 'assigned' || a.what === 'created');
    return replaySteps({ dir: this.dir(canvas), layout: this.layout(canvas).totems, activity, assignedAt: assignedAt || (first && first.at) || null });
  }

  /* One box of an agent canvas as its totem's script holds it, with its
   * base, for an agent to read before it sends <Replace> (t-d6b70db1e8). */
  section(canvas, { id = null, at = null } = {}) {
    const totems = this.layout(canvas).totems;
    const look = (t) => { const text = this.read(canvas, t.file); return text == null ? null : { t, text }; };
    let pool;
    if (id) pool = totems.map(look).filter((x) => x && x.text.includes(`id="${id}"`));
    else {
      const name = unlabel(String(at).split('>')[0]);
      pool = totems.filter((t) => norm(t.name) === norm(name)).map(look).filter(Boolean);
      if (!pool.length) throw new Refusal(`${canvas} has no totem "${name}".`);
    }
    for (const { t, text } of pool) {
      const b = boxIn(text, { id, at });
      if (b && b.many) throw new Refusal(`"${at}" fits ${b.many} boxes in ${t.name} - name the box by its id instead.`);
      if (!b) continue;
      const commit = this.history && this.history.on(canvas) ? this.history.head(canvas) : null;
      const hash = boxHash(b.text);
      return { ...b, totemName: t.name, totemId: t.id, file: t.file, hash, base: commit ? `${hash}.${commit.slice(0, 12)}` : hash };
    }
    throw new Refusal(id ? `no box on ${canvas} has the id ${id}.` : `"${at}" names no box in ${canvas}.`);
  }

  /* Every totem's script now, in the order they are drawn, with its id on
   * <Totem> for an agent to keep when it sends the script back. */
  scripts(canvas) {
    return this.layout(canvas).totems.map((t) => ({ id: t.id, name: t.name, owner: t.owner || null, script: withId(this.read(canvas, t.file), t.id) }));
  }

  /* --------------------------------------------------------------- drops */

  /* What drop="d-..." names, taken from bronze: words for a <Note> or
   * <Text>, a file under the name it was dropped with for a <File>. */
  resolveDrops(parsed, canvas) {
    const used = [];
    const visit = (node) => {
      const id = node.attrs && node.attrs.drop;
      if (id) {
        let d;
        try { d = this.bronze.get(id); } catch (e) {
          if (e instanceof BronzeError) throw new Refusal(`drop ${id} is not in the Inbox - it may have been forgotten.`, node);
          throw e;
        }
        if (d.canvas !== canvas) throw new Refusal(`drop ${id} is not for ${canvas}: ${d.canvas ? `the user chose ${d.canvas} for it` : 'the user has not chosen a canvas for it yet'}.`, node);
        const file = this.bronze.file(id);
        if (node.tag === 'File') {
          if (d.kind === 'text') throw new Refusal(`drop ${id} is typed text - place it with <Note name="..." drop="${id}"/> or <Text drop="${id}"/>.`, node);
          node.attrs.path = file;
          node.as = d.name;
        } else {
          if (d.kind !== 'text' && d.kind !== 'md') throw new Refusal(`drop ${id} is ${d.kind === 'image' ? 'an image' : `a ${d.kind === 'docx' ? 'Word file' : 'PDF'}`} - place it with <File drop="${id}"/>.`, node);
          node.text = fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n').trim();
          if (node.text.length > LIMITS.text) throw new Refusal(`drop ${id} is longer than ${LIMITS.text} characters - place it with <File drop="${id}"/>${d.kind === 'text' ? ' after dropping it as a .md file' : ''}.`, node);
        }
        used.push(id);
      }
      for (const c of node.children || []) visit(c);
    };
    visit(parsed.totem);
    return used;
  }

  /* -------------------------------------------------------------- render */

  /* What CanvasX groups a totem by: its items' boxes and its marker, a
   * point. An empty totem is its marker alone. */
  reachOf(state, mine) {
    const items = Object.entries(KIND).flatMap(([k, kind]) => (state[k] || []).filter((x) => mine.has(x.id)).map((x) => visualBox(x, kind)));
    const marker = (state.totems || []).find((x) => mine.has(x.id));
    return union([...items, marker ? { minX: marker.x, minY: marker.y, maxX: marker.x, maxY: marker.y } : null]);
  }

  /* One totem drawn onto the state: laid out where NoteX puts a new totem,
   * then moved to its pin, clear of the totems drawn before it. */
  drawOne(canvas, fabricDir, state, text, entry, drawn, newId = undefined, claimId = undefined) {
    const parsed = parseScript(text);
    if (parsed.kind !== 'totem') throw new Refusal(`${canvas} is an agent canvas, drawn from whole totem scripts.`);
    if (norm(parsed.canvas) !== norm(canvas)) throw new Refusal(`the script is for ${parsed.canvas}, not ${canvas}.`, parsed.totem);
    if (norm(parsed.totem.attrs.name) !== norm(entry.name)) throw new Refusal(`the script's totem is "${parsed.totem.attrs.name}", but it is kept as "${entry.name}".`, parsed.totem);
    const drops = this.resolveDrops(parsed, canvas);
    // Links into other totems are held back until every totem is drawn (t-495f823875).
    const late = [];
    const out = layoutTotem(parsed, state, { owner: entry.owner || 'agent', fabricDir, agentCanvas: true, lateWires: late,
      fileId: fileIds(entry.id), totemId: entry.id, ...(newId ? { newId } : {}), ...(claimId ? { claimId } : {}) });
    const mine = new Set(out.written);
    const items = Object.entries(KIND).flatMap(([k, kind]) => (state[k] || []).filter((x) => mine.has(x.id)).map((x) => ({ x, kind })));
    // The pin is the corner of the totem's items; an empty totem, until now
    // never measured and so never kept clear, is pinned by its marker.
    const reach = this.reachOf(state, mine);
    const box = union(items.map(({ x, kind }) => visualBox(x, kind))) || reach;
    let at = entry.at || (box ? { x: box.minX, y: box.minY } : { x: 0, y: 0 });
    const shifted = (p) => (reach ? { minX: reach.minX + p.x - box.minX, minY: reach.minY + p.y - box.minY, maxX: reach.maxX + p.x - box.minX, maxY: reach.maxY + p.y - box.minY } : null);
    // A totem that grew pushes the ones after it, never the other way round,
    // until its items and marker are TOTEM_GAP clear of every earlier one.
    for (let clash; reach && (clash = drawn.find((d) => bboxDistance(d, shifted(at)) < TOTEM_GAP));) at = { x: clash.maxX + TOTEM_GAP + box.minX - reach.minX, y: at.y };
    if (box) {
      const dx = at.x - box.minX, dy = at.y - box.minY;
      for (const k of ['areas', 'drawings', 'files', 'totems']) for (const it of state[k] || []) if (mine.has(it.id)) move(it, dx, dy);
      for (const b of out.boxes) b.at = at;
      drawn.push(shifted(at));
    }
    return { out, at, drops, mine, late };
  }

  /* The canvas's content rebuilt from its scripts, on the state the writer
   * hands over; overrides are new scripts for totems, tried as sent - one
   * from notex_write or the placer, or all of an ask's at once
   * (t-b5d4a34951). */
  build(canvas, fabricDir, state, overrides = [], remove = []) {
    // The canvas's lasting id: CanvasX never saves an agent canvas, so NoteX gives it one (t-865315659d).
    if (!CANVAS_ID.test(state.canvasId || '')) state.canvasId = newCanvasId();
    const old = CONTENT.flatMap((k) => (state[k] || []).map((x) => x.id));
    for (const k of CONTENT) state[k] = [];
    // A totem the agent deleted, as the user asked (t-44045fd69e), is not drawn again.
    const gone = new Set(remove.map(norm));
    const all = this.layout(canvas).totems.map((t) => ({ ...t }));
    const entries = all.filter((t) => !gone.has(norm(t.name)));
    const deleted = all.filter((t) => gone.has(norm(t.name)));
    /* Each new script to the totem it replaces: by its id, so a new name
     * renames that totem in its own file; without an id, by its name, as
     * before ids; else a new totem, its file named from a new id
     * (t-8464839f1d, t-a484b5d0de). */
    const fresh = new Map();
    const keep = ' - keep the id notex_read gives on <Totem>, or leave id out for a new totem.';
    for (const o of overrides) {
      let e;
      if (o.id) {
        if (!TOTEM_ID.test(o.id)) throw new Refusal(`"${o.id}" is not a totem id${keep}`);
        e = entries.find((x) => x.id === o.id);
        if (!e) throw new Refusal(`no totem on ${canvas} has the id ${o.id}${deleted.some((x) => x.id === o.id) ? ' - it is being deleted' : ''}${keep}`);
        // Two totems with one name could not be told apart by their places (t-6dd60cbf5f).
        const clash = entries.find((x) => x !== e && norm(x.name) === norm(o.name));
        if (clash) throw new Refusal(`the totem "${e.name}" cannot be renamed "${o.name}": another totem on ${canvas} is called that.`);
        if (e.name !== o.name) { e.renamedFrom = e.name; e.name = o.name; }
      } else {
        e = entries.find((x) => norm(x.name) === norm(o.name));
        if (!e) { const id = newTotemId(); e = { id, name: o.name, file: `${id}.totem`, owner: o.owner, at: null }; entries.push(e); }
      }
      if (fresh.has(e)) throw new Refusal(`the totem "${o.name}" came twice - send each totem once.`);
      fresh.set(e, o);
    }
    const out = { written: [], touched: new Set(), removed: old, boxes: [], texts: [], copies: [], wires: [], totemId: null, check: null };
    const totems = [], drawn = [], placed = [], pushed = [];
    const newId = newIds(); // one source of ids for every totem and the links drawn after them
    // A box id names one box on the whole canvas (t-992fe0054e).
    const claimed = new Set();
    const claimId = (id) => (claimed.has(id) ? false : (claimed.add(id), true));
    for (const e of entries) {
      const override = fresh.get(e);
      const isNew = Boolean(override);
      if (isNew) e.owner = override.owner;
      // A script kept from now on carries its boxes' lasting ids (t-992fe0054e).
      const tries = isNew ? [['new', withBoxIds(withId(override.script, e.id), this.read(canvas, e.file))]] : [['current', this.read(canvas, e.file)], ['good', this.read(canvas, e.file, 'good')]];
      const errors = [];
      let done = null;
      for (const [which, text] of tries) {
        if (text == null) { errors.push(`${which}: no script`); continue; }
        const before = JSON.stringify(Object.fromEntries(CONTENT.map((k) => [k, state[k]])));
        const claimedBefore = [...claimed];
        try {
          done = { which, text, ...this.drawOne(canvas, fabricDir, state, text, e, drawn, newId, claimId) };
          break;
        } catch (err) {
          if (!(err instanceof ScriptError || err instanceof Refusal)) throw err;
          // A totem that failed leaves nothing half-drawn, and none of its box ids taken.
          Object.assign(state, JSON.parse(before));
          claimed.clear();
          for (const id of claimedBefore) claimed.add(id);
          if (isNew) throw err;
          errors.push(`${which}: ${err.message}`);
        }
      }
      if (!done) { totems.push({ totem: e.name, drawn: 'none', errors }); continue; }
      if (e.at && done.at.x !== e.at.x) pushed.push(e.name);
      e.at = done.at;
      e.mine = done.mine;
      e.drawnFrom = done.which;
      e.text = done.text;
      e.drops = dropAddresses(parseScript(done.text));
      e.late = done.late;
      out.written.push(...done.out.written);
      out.boxes.push(...done.out.boxes);
      out.texts.push(...done.out.texts);
      out.copies.push(...done.out.copies);
      placed.push(...done.drops);
      totems.push({ totem: e.name, drawn: done.which, errors });
    }
    const spaced = [...new Set([...pushed, ...this.spaceOut(entries, state)])];
    /* The links into other totems, now that every totem is drawn and spaced. One
     * whose other end is gone refuses a script just sent; a totem drawn from its
     * kept script is drawn without it and says so (t-495f823875). */
    const late = entries.flatMap((e) => (e.late || []).map((w) => ({ ...w, entry: e })));
    const links = emitLateWires(state, late, { owner: 'agent', newId });
    for (const { wire, error } of links.failed) {
      if (wire.entry.drawnFrom === 'new') throw error;
      const said = totems.find((t) => t.totem === wire.entry.name);
      if (said) said.errors.push(`a link was left out: ${error.message}`);
    }
    out.written.push(...links.out.written);
    out.wires.push(...links.out.wires);
    // A file drawn again keeps its id (t-4fd88c0507): it is written, not removed.
    const again = new Set(out.written);
    out.removed = old.filter((id) => !again.has(id));
    return { out, entries, totems, placed, spaced, deleted };
  }

  /* The drawn canvas grouped the way CanvasX groups it (magneticTotems): a
   * totem whose items another totem's marker or items would take is moved
   * right, the later of the two, TOTEM_GAP clear, until every totem holds
   * only its own. Run at every render, so every change is checked
   * (t-5c984630aa). The names of the totems moved. */
  spaceOut(entries, state) {
    const moved = new Set();
    for (let round = 0; round < SPACING_ROUNDS; round++) {
      const owner = new Map();
      entries.forEach((e, i) => { for (const id of e.mine || []) owner.set(id, i); });
      let pair = null;
      for (const [item, totem] of magneticTotems(state)) {
        const a = owner.get(item.id), b = owner.get(totem.id);
        if (a !== undefined && b !== undefined && a !== b) { pair = [Math.min(a, b), Math.max(a, b)]; break; }
      }
      if (!pair) break;
      const [first, later] = pair.map((i) => entries[i]);
      const a = this.reachOf(state, first.mine), b = this.reachOf(state, later.mine);
      const dx = Math.max(a.maxX + TOTEM_GAP - b.minX, TOTEM_GAP);
      for (const k of ['areas', 'drawings', 'files', 'totems']) for (const it of state[k] || []) if (later.mine.has(it.id)) move(it, dx, 0);
      later.at = { x: later.at.x + dx, y: later.at.y };
      moved.add(later.name);
    }
    return [...moved];
  }

  /* Draws the canvas from its scripts, through the writer's safe write
   * (backup, temp file, read-back); with override (one totem) or overrides
   * (several), new scripts kept only if the whole canvas draws with all of
   * them. null when the canvas changed under the write - try again. */
  render(canvas, { override = null, overrides = null, remove = [], branch = null } = {}) {
    const fabricDir = this.writer.canvasDir(canvas);
    if (!isAgentCanvas(fabricDir)) throw new Refusal(`${canvas} is not assigned to the agent - the user assigns it in CanvasX.`);
    const tried = overrides || (override ? [override] : []);
    let built = null;
    const result = this.writer.write(fabricDir, canvas, (state) => {
      built = this.build(canvas, fabricDir, state, tried, remove);
      return built.out;
    }, tried.length ? tried[0].owner : (remove.length ? 'NoteX agent' : null));
    if (result === null) return null;

    const dir = this.dir(canvas);
    fs.mkdirSync(path.join(dir, 'good'), { recursive: true });
    const when = this.now();
    const stamp = new Date(when).toISOString().replace(/[:.]/g, '-');
    for (const e of built.entries) {
      if (e.drawnFrom === 'new') {
        // The script it replaces is kept among the versions before the new one takes its place.
        const was = this.read(canvas, e.file);
        if (was != null && was !== e.text) {
          const vdir = path.join(dir, 'versions', e.file.replace(/\.totem$/, ''));
          fs.mkdirSync(vdir, { recursive: true });
          fs.writeFileSync(path.join(vdir, `${stamp}.totem`), was);
        }
        fs.writeFileSync(path.join(dir, e.file), e.text);
      }
      if (e.drawnFrom === 'new' || e.drawnFrom === 'current') fs.writeFileSync(path.join(dir, 'good', e.file), e.text);
    }
    // A deleted totem's script is kept among its versions, then goes (t-dbfe16a2b9).
    for (const e of built.deleted) {
      const was = this.read(canvas, e.file) ?? this.read(canvas, e.file, 'good');
      if (was != null) {
        const vdir = path.join(dir, 'versions', e.file.replace(/\.totem$/, ''));
        fs.mkdirSync(vdir, { recursive: true });
        fs.writeFileSync(path.join(vdir, `${stamp}-deleted.totem`), was);
      }
      for (const f of [path.join(dir, e.file), path.join(dir, 'good', e.file)]) fs.rmSync(f, { force: true });
    }
    // A totem left out holds none of its drops on the canvas now.
    const layout = { totems: built.entries.map(({ id, name, file, owner, at, drops }) => ({ id, name, file, owner: owner || null, at: at || null, drops: drops || [] })) };
    fs.writeFileSync(path.join(dir, 'layout.json'), JSON.stringify(layout, null, 2));
    for (const e of built.entries) if (e.renamedFrom) this.note(canvas, 'renamed', { id: e.id, from: e.renamedFrom, to: e.name });
    /* Kept in the canvas's history, once its scripts are all written: one
     * commit per write that changed them, by whoever wrote. A failing commit
     * is said, never a failed write (t-b3d20f5afa, t-6281cf4449). */
    if (this.history && this.history.on(canvas)) {
      const who = [...new Set(tried.map((o) => o.owner).filter(Boolean))].join(', ') || (remove.length ? 'NoteX agent' : 'NoteX');
      try { this.history.commit(canvas, this.snapshot(canvas), { who, at: when, branch }); } catch (e) { this.log(`Keeping ${canvas}'s history failed: ${e.message}`); }
    }
    for (const id of new Set(built.placed)) {
      try { if (this.bronze.get(id).status !== 'placed') this.bronze.mark(id, 'placed'); } catch (_) { /* forgotten meanwhile */ }
    }
    const left = built.totems.filter((t) => t.drawn !== 'current' && t.drawn !== 'new');
    if (left.length) this.log(`${canvas}: ${left.map((t) => `${t.totem} drawn from ${t.drawn === 'good' ? 'its last good script' : 'nothing'}`).join('; ')}.`);
    const totemsSaid = built.totems.map(({ totem, drawn, errors }) => ({ totem, drawn, errors }));
    fs.writeFileSync(path.join(dir, 'last-render.json'), JSON.stringify({ at: new Date(this.now()).toISOString(), totems: totemsSaid, placed: [...new Set(built.placed)] }, null, 2));
    this.note(canvas, 'render', { totems: totemsSaid.map((t) => `${t.totem}: ${t.drawn}`), placed: [...new Set(built.placed)] });
    if (built.spaced.length) {
      this.note(canvas, 'spaced', { totems: built.spaced });
      this.log(`${canvas}: moved ${built.spaced.join(', ')} clear of the totems beside ${built.spaced.length === 1 ? 'it' : 'them'}.`);
    }
    // What is on the canvas now goes on to RAGX (t-7513cdd783).
    if (this.onRendered) this.onRendered(canvas);
    return { ...result.report, totems: built.totems, placed: [...new Set(built.placed)], spaced: built.spaced };
  }

  /* A script the writer queued for an agent canvas. true when finished. */
  apply(entry) {
    // Every script that reaches an agent canvas is in its activity, kept or not (t-16d16a4f85).
    const finish = (status, result) => {
      this.note(entry.canvas, 'script', { status, owner: entry.owner, change: entry.what, message: status === 'written' ? null : result.message || null });
      return this.writer.finish(entry, status, result);
    };
    const parsed = parseScript(entry.script);
    try {
      // Edit and Remove by a box's lasting id, which survives redraws now (t-6168aa7aed, superseding t-c552268797).
      if (parsed.kind === 'edit') {
        const totems = this.layout(entry.canvas).totems;
        const groups = new Map();
        for (const e of parsed.edits) {
          if (!BOX_ID.test(e.attrs.id)) throw new Refusal(`on an agent canvas <${e.tag}> names a box by its lasting id, id="bx-..." as notex_read shows it - not ${e.attrs.id}.`);
          const t = totems.find((x) => (this.read(entry.canvas, x.file) || '').includes(`id="${e.attrs.id}"`));
          if (!t) throw new Refusal(`no box on ${entry.canvas} has the id ${e.attrs.id}.`);
          if (!groups.has(t)) groups.set(t, []);
          groups.get(t).push(e);
        }
        const overrides = [];
        for (const [t, edits] of groups) {
          const kept = this.read(entry.canvas, t.file);
          const script = editById(kept, edits);
          const clash = this.lockClash(entry.canvas, kept, script, parsed.lock);
          if (clash) throw new Refusal(`box ${clash.id} is being edited by ${clash.owner} until ${utc(clash.expires)} - read it again after that, or work on another box.`);
          overrides.push({ name: t.name, id: t.id, script, owner: entry.owner });
        }
        const r = this.render(entry.canvas, { overrides });
        if (r === null) return false;
        if (parsed.lock) this.unlock(entry.canvas, parsed.lock);
        return finish('written', r);
      }
      let override, branch = null;
      if (parsed.kind === 'replace') {
        // One box sent back in place of the one read, if it has not changed since (t-95ba95f757).
        const found = this.section(entry.canvas, { id: parsed.id, at: parsed.at });
        const [hash, commit] = String(parsed.base).split('.');
        if (hash !== found.hash) {
          throw new Refusal(`the box ${found.id || parsed.at} in ${found.totemName} changed since you read it (base ${parsed.base}). Here it is now, with its base ${found.base} - make your change on it and send <Replace> again:\n${found.text}`);
        }
        if (parsed.node.tag !== found.node.tag) throw new Refusal(`<Replace> holds a <${parsed.node.tag}>, but the box it replaces is a <${found.node.tag}> - send the same kind of box.`);
        if (parsed.node.attrs.id && found.id && parsed.node.attrs.id !== found.id) throw new Refusal(`the box inside <Replace> carries id ${parsed.node.attrs.id}, but it replaces ${found.id} - keep its own id, or leave it out.`);
        let box = entry.script.slice(parsed.node.start, parsed.node.closeEnd ?? parsed.node.openEnd);
        const after = 1 + parsed.node.tag.length;
        if (found.id && !parsed.node.attrs.id) box = `${box.slice(0, after)} id="${found.id}"${box.slice(after)}`;
        const kept = this.read(entry.canvas, found.file);
        const merged = `${kept.slice(0, found.start)}${box}${kept.slice(found.end)}`;
        try { parseScript(merged); } catch (e) {
          if (e instanceof ScriptError) throw new Refusal(`with the box put into ${found.totemName}'s script${e.line ? ` (line ${e.line} there)` : ''}: ${e.message}`);
          throw e;
        }
        override = { name: found.totemName, id: found.totemId, script: merged, owner: entry.owner };
        // Read at an older commit: kept in the history as a branch from it, merged (t-1054ebb165).
        if (commit && this.history && this.history.on(entry.canvas)) {
          const then = this.history.fileAt(entry.canvas, commit, found.file);
          const was = then != null ? (() => { try { return boxIn(then, { id: found.id, at: found.id ? null : parsed.at }); } catch (_) { return null; } })() : null;
          if (was && !was.many) branch = { from: commit, file: found.file, script: `${then.slice(0, was.start)}${box}${then.slice(was.end)}`, label: `${found.totemName} > ${found.id || parsed.at}` };
        }
      } else if (parsed.kind === 'add') {
        // Put into the totem's kept script, then drawn as that whole script (t-3425488a33).
        const name = unlabel(parsed.at.split('>')[0]);
        const t = this.layout(entry.canvas).totems.find((x) => norm(x.name) === norm(name));
        const kept = t && this.read(entry.canvas, t.file);
        if (!kept) throw new Refusal(`${entry.canvas} has no totem "${name}" - an <Add> goes into a totem already there; start a new one with a whole <Totem> script.`);
        const merged = addInto(kept, entry.script);
        override = { name: merged.totem, id: t.id, script: merged.script, owner: entry.owner };
      } else {
        override = { name: parsed.totem.attrs.name, id: parsed.totem.attrs.id || null, script: entry.script, owner: entry.owner };
      }
      // Another agent's lock on a box this write changes refuses it (t-22b4611c80).
      const token = parsed.lock || null;
      if (parsed.kind === 'totem') override.script = override.script.replace(/(<Totem\b(?:[^>"]|"[^"]*")*?)\s+lock="[^"]*"/, '$1');
      const keptT = this.layout(entry.canvas).totems.find((x) => (override.id ? x.id === override.id : norm(x.name) === norm(override.name)));
      const kept = keptT ? this.read(entry.canvas, keptT.file) : null;
      const next = kept != null ? withBoxIds(withId(override.script, keptT.id), kept) : null;
      // A whole totem sent back with a box missing loses it by mistake; Remove takes one on purpose (t-a19b148b6b).
      if (parsed.kind === 'totem' && kept != null) {
        const now = boxTexts(next);
        const names = boxNames(kept);
        const lost = [...boxTexts(kept).keys()].filter((id) => !now.has(id));
        if (lost.length) throw new Refusal(`this would take ${lost.length === 1 ? 'a box' : `${lost.length} boxes`} off ${keptT.name}: ${lost.map((id) => `"${names.get(id) || id}" (${id})`).join(', ')}. Keep each box's id="bx-..." when you send a totem back; to take a box off, send <Remove id="..."> instead.`);
      }
      const clash = kept != null ? this.lockClash(entry.canvas, kept, next, token) : null;
      if (clash) throw new Refusal(`box ${clash.id} is being edited by ${clash.owner} until ${utc(clash.expires)} - read it again after that, or work on another box.`);
      const r = this.render(entry.canvas, { override, branch });
      if (r !== null && token) this.unlock(entry.canvas, token); // the holder's write releases its lock
      if (r === null) return false;
      return finish('written', r);
    } catch (e) {
      if (e instanceof Refusal || e instanceof ScriptError) return finish('refused', { message: e.message, line: e.line || null });
      if (e instanceof FabricError && e.code === 'bad-json') return false;
      this.log(`Drawing ${entry.canvas} for ${entry.owner} failed: ${e.stack || e.message}`);
      return finish('failed', { message: e.message });
    }
  }
}
