// Finds email call-to-action buttons written by hand in api/**/*.js and says,
// for each, whether the markup around it centres it in the column.
// Used by scripts/test-email-button-centered.mjs (owner, 2026-12-24: the holiday
// notice's "Open your dashboard" sat at the left edge of the email).
//
// A "button" is an <a> whose own style gives it a box: padding plus a
// background, or padding plus display:block / inline-block (the bulletproof
// pattern puts the fill on the <td> around it). Text links carry no padding.
// Not scanned: a button whose padding and fill both sit on the <td>, with a
// plain <a> inside. None exists in api/ today; a new one must carry padding on
// the <a> (as button() in api/_email-layout.js does) so this scan sees it.
//
// Centring is read from the nearest markup around the anchor, inside the same
// template literal (the walk stops at a backtick):
//   - the anchor is display:block with text-align:center (a full-width bar)
//   - the first ancestor that states an alignment states center: <center>,
//     align="center", or text-align:center on a td, th, p or div
//   - a shrink-wrapped table (the filled-cell button) is centred only by its own
//     align="center" / margin auto, or by an ancestor cell's align="center"
//     attribute; text-align does not move a table.
// Anything the walk cannot prove centred is reported, so a new button has to be
// written so that its centring is visible right where it is built.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const CONTAINERS = new Set(['table', 'tr', 'tbody', 'thead', 'td', 'th', 'p', 'div', 'center', 'span', 'strong', 'b', 'em', 'font', 'h1', 'h2', 'h3', 'li', 'ul', 'ol', 'section', 'a']);
const VOID = new Set(['br', 'img', 'hr', 'meta', 'input', 'link', 'col']);

function styleOf(tag) {
  const m = tag.match(/\bstyle\s*=\s*"([^"]*)"/i) || tag.match(/\bstyle\s*=\s*'([^']*)'/i);
  return m ? m[1].replace(/\s+/g, '').toLowerCase() : '';
}
function attr(tag, name) {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*["']?([^"'\\s>]*)`, 'i'));
  return m ? m[1].toLowerCase() : '';
}

/** Is this <a ...> opening tag styled as a button? */
export function isButtonAnchor(tag) {
  const s = styleOf(tag);
  if (!/padding(-[a-z]+)?:/.test(s)) return false;
  return /background(-color)?:/.test(s) || /\bbgcolor=/i.test(tag) || /display:(inline-)?block/.test(s);
}

function tableIsCentred(tag) {
  const s = styleOf(tag);
  if (attr(tag, 'align') === 'center') return true;
  if (/margin:[^;]*\bauto\b/.test(s)) return true;
  return /margin-left:auto/.test(s) && /margin-right:auto/.test(s);
}
function tableIsFullWidth(tag) {
  return attr(tag, 'width') === '100%' || /(^|;)width:100%/.test(styleOf(tag));
}
function statedAlign(tag) {
  const a = attr(tag, 'align');
  if (a) return a;
  const m = styleOf(tag).match(/(?:^|;)text-align:([a-z-]+)/);
  return m ? m[1].replace('-webkit-', '') : '';
}

/**
 * Walk back from `index` (the anchor's "<") over the html tags of the same
 * template. Returns { centred, reason }.
 */
export function centringAt(src, index, anchorTag) {
  const own = styleOf(anchorTag);
  if (/display:block/.test(own) && /text-align:center/.test(own)) return { centred: true, reason: 'full-width bar' };
  const open = [];
  const closers = [];
  let i = index - 1;
  let shrinkTable = false;
  let pendingCell = null;
  let depth = 0;
  while (i >= 0) {
    const ch = src[i];
    if (ch === '`') break;
    if (ch === '}' ) {
      // Skip a ${ ... } interpolation as a unit (it may hold nested templates).
      let level = 1; let j = i - 1;
      while (j >= 0 && level > 0) { if (src[j] === '}') level++; else if (src[j] === '{') level--; j--; }
      if (j >= 0 && src[j] === '$') { i = j - 1; continue; }
      i--; continue;
    }
    if (ch !== '>') { i--; continue; }
    const start = src.lastIndexOf('<', i);
    if (start < 0) break;
    const tag = src.slice(start, i + 1);
    i = start - 1;
    const m = tag.match(/^<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b/);
    if (!m) continue;
    const closing = m[1] === '/';
    const name = m[2].toLowerCase();
    if (!CONTAINERS.has(name) || VOID.has(name) || /\/>$/.test(tag)) continue;
    if (closing) { closers.push(name); continue; }
    const pending = closers.lastIndexOf(name);
    if (pending >= 0) { closers.splice(pending, 1); continue; }
    open.push(tag);
    depth++;
    if (name === 'tr' || name === 'tbody' || name === 'thead') continue;
    if (name === 'center') return { centred: true, reason: '<center>' };
    if (name === 'table') {
      if (tableIsCentred(tag)) return { centred: true, reason: 'centred table' };
      const cellAlign = pendingCell;
      pendingCell = null;
      if (!tableIsFullWidth(tag)) { shrinkTable = true; continue; }
      // A full-width table: its cell's alignment places the button.
      if (cellAlign === 'center') return { centred: true, reason: 'cell of a full-width table centres it' };
      if (cellAlign && cellAlign !== 'center') return { centred: false, reason: `cell of a full-width table aligns it ${cellAlign}` };
      continue;
    }
    const align = statedAlign(tag);
    if ((name === 'td' || name === 'th') && !shrinkTable) {
      // Decided when its table is reached: a cell of a shrink-wrapped table
      // only centres the label inside the button.
      pendingCell = align || null;
      continue;
    }
    if (shrinkTable) {
      if (attr(tag, 'align') === 'center') return { centred: true, reason: 'cell align=center holds the button table' };
      if (align === 'left' || align === 'right') return { centred: false, reason: `button table sits in a ${align}-aligned <${name}>` };
      continue;
    }
    if (align === 'center') return { centred: true, reason: `<${name}> centres it` };
    if (align === 'left' || align === 'right' || align === 'start' || align === 'end') return { centred: false, reason: `<${name}> aligns it ${align}` };
    if (depth > 12) break;
  }
  return { centred: false, reason: shrinkTable ? 'button table is not centred' : 'nothing around the button centres it' };
}

/** Every button anchor in one source text. */
export function scanSource(src, file = '') {
  const text = src.replace(/\r\n/g, '\n');
  const out = [];
  const re = /<a\b[^>]*>/gi;
  let m;
  while ((m = re.exec(text))) {
    const tag = m[0];
    if (!isButtonAnchor(tag)) continue;
    const line = text.slice(0, m.index).split('\n').length;
    out.push({ file, line, tag, ...centringAt(text, m.index, tag) });
  }
  return out;
}

async function walk(dir, acc = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, acc);
    else if (/\.js$/.test(entry.name)) acc.push(full);
  }
  return acc;
}

/** Scan api/**\/*.js under `root`. Returns every button found. */
export async function scanApi(root) {
  const files = await walk(path.join(root, 'api'));
  const all = [];
  for (const file of files.sort()) {
    const src = await readFile(file, 'utf8');
    all.push(...scanSource(src, path.relative(root, file).split(path.sep).join('/')));
  }
  return all;
}
