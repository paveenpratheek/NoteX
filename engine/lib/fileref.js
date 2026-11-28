/* One ref for every file on every canvas (t-1267d9303d): <canvasId>/<fileId>.
 *
 * A canvas's lasting id is kept in its fabric.json - File Fabric mints it for
 * the user's canvases, NoteX for agent canvases (t-865315659d) - so a ref
 * names one file across all canvases, even when two canvases share a file id.
 *
 * On an agent canvas a file's id is worked out, not drawn at random: from its
 * totem's lasting id, the file it names (a drop id, or the file name of its
 * path) and how many of that file came before it in the totem, so it lasts
 * from render to render and notex_read can give it from the script alone
 * (t-4fd88c0507).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { listFabrics, readFabric } from './fabric.js';

export const CANVAS_ID = /^cv-[0-9a-f]{12}$/;
export const FILE_REF = /^(cv-[0-9a-f]{12})\/([A-Za-z0-9_.-]{1,80})$/;
export const MAX_FILE = 15 * 1024 * 1024;   // as Work Desks and AutomatU hand a file over

export const newCanvasId = () => 'cv-' + crypto.randomBytes(6).toString('hex');

const unescape = (s) => String(s).replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/* What a <File> names: its drop, or its path's file name (case kept apart from
 * nothing: Windows names are one file whatever their case). */
export function fileKey(attrs) {
  if (attrs.drop) return `drop:${attrs.drop}`;
  return `path:${String(attrs.path || '').split(/[\\/]/).pop().toLowerCase()}`;
}

/* The ids of one totem's files, in the order the script holds them. */
export function fileIds(totemId) {
  const seen = new Map();
  return (attrs) => {
    const key = fileKey(attrs);
    const n = seen.get(key) || 0;
    seen.set(key, n + 1);
    return 'f-' + crypto.createHash('sha256').update(`${totemId}\n${key}\n${n}`).digest('hex').slice(0, 16);
  };
}

const FILE_TAG = /<File\b((?:[^>"]|"[^"]*")*?)(\s*\/?)>/g;
const ATTR = (name) => new RegExp(`\\s${name}="([^"]*)"`);

/* A totem's script with ref="<canvasId>/<fileId>" on each <File>, as an agent
 * reads it; a ref already there (a script sent back) is replaced. */
export function withFileRefs(script, totemId, canvasId) {
  if (!CANVAS_ID.test(canvasId || '') || !totemId) return script;
  const id = fileIds(totemId);
  return String(script).replace(FILE_TAG, (whole, attrs, end) => {
    const plain = attrs.replace(/\sref="[^"]*"/g, '');
    const drop = plain.match(ATTR('drop')), p = plain.match(ATTR('path'));
    const ref = `${canvasId}/${id({ drop: drop ? unescape(drop[1]) : null, path: p ? unescape(p[1]) : '' })}`;
    return `<File${plain} ref="${ref}"${end}>`;
  });
}

/* ----------------------------------------------------------- finding a ref */

const seenIds = new Map();   // fabric.json path -> { mtimeMs, canvasId }

function canvasIdOf(dir) {
  const file = path.join(dir, 'fabric.json');
  let st;
  try { st = fs.statSync(file); } catch (_) { return null; }
  const was = seenIds.get(file);
  if (was && was.mtimeMs === st.mtimeMs) return was.canvasId;
  let canvasId = null;
  try {
    const root = JSON.parse(fs.readFileSync(file, 'utf8'));
    const d = root.data ? root.data : root;
    canvasId = CANVAS_ID.test(d.canvasId || '') ? d.canvasId : null;
  } catch (_) { /* unreadable: no id */ }
  seenIds.set(file, { mtimeMs: st.mtimeMs, canvasId });
  return canvasId;
}

export class RefError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.md': 'text/markdown', '.txt': 'text/plain' };

/* The file a ref names, by its ids only: the canvas whose fabric.json holds
 * the canvas id, then the file with that id on it. Never a name lookup, never
 * a guess: an unknown ref, a canvas id two canvases share, or a file too large
 * is refused with why (t-1267d9303d). */
export function resolveRef(workspace, ref) {
  const m = FILE_REF.exec(String(ref || '').trim());
  if (!m) throw new RefError(400, 'bad-ref', `"${ref}" is not a file ref - it is <canvas id>/<file id>, as notex_read gives it in ref="...".`);
  const [, canvasId, fileId] = m;
  const holders = listFabrics(workspace).filter((f) => canvasIdOf(f.dir) === canvasId);
  if (!holders.length) throw new RefError(404, 'no-canvas', `No canvas has the id ${canvasId} - read the canvas again with notex_read for its refs now.`);
  if (holders.length > 1) {
    throw new RefError(409, 'two-canvases', `${holders.map((f) => f.name).join(' and ')} share the canvas id ${canvasId}: one was copied outside File Fabric, so NoteX cannot tell which is meant. Tell the user.`);
  }
  const { dir, name: canvas } = holders[0];
  const root = readFabric(dir).state;
  const state = root.data ? root.data : root;
  const f = (state.files || []).find((x) => String(x.id) === fileId);
  if (!f) throw new RefError(404, 'no-file', `${canvas} has no file ${fileId} now - read it again with notex_read for its refs now.`);
  const name = String(f.name || '');
  let data = null;
  if (name && path.basename(name) === name) {
    const src = path.join(dir, 'sources', name);
    try {
      const st = fs.statSync(src);
      if (st.size > MAX_FILE) throw new RefError(413, 'too-large', `${name} is ${Math.round(st.size / 1048576)} MB - over the ${MAX_FILE / 1048576} MB a file is handed over at.`);
      data = fs.readFileSync(src);
    } catch (e) { if (e instanceof RefError) throw e; }
  }
  if (!data) {
    const u = /^data:([\w/+.-]+);base64,(.+)$/.exec(f.imageDataUrl || '');
    if (u) data = Buffer.from(u[2], 'base64');
  }
  if (!data) throw new RefError(404, 'no-bytes', `${name || fileId} is on ${canvas}, but its file is not in the canvas's sources folder.`);
  const mime = TYPES[path.extname(name).toLowerCase()] || 'application/octet-stream';
  return { ref: `${canvasId}/${fileId}`, canvas, name, mime, size: data.length, isImage: mime.startsWith('image/'), data };
}
