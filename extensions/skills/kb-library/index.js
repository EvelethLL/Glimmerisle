// kb-library：资料库——主人自己放进 files/ 文件夹的 txt/md/csv/xlsx，按关键词检索。
// 设计要点：
// - 只用 node 内置模块，不依赖宿主 node_modules；不联网、无权限需求（fs 直读本扩展自己的持久化目录）。
// - 文件随时增删改，不用重启：每次查询前按 mtime/size 校验缓存，变了就重新解析。
// - xlsx 用自带的极简 zip + SpreadsheetML 解析（xlsx 本质是 zip），只读需要的几个 xml 部件。
// - 检索是关键词匹配（整句优先 + 词 + 中文二元组兜底），命中给原文片段，由模型自行判断是否适用。
import fs from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

const FILES_DIR = 'files';
const PLACEHOLDER = '_把资料文件放进这个文件夹.txt';
const SUPPORTED = /\.(txt|md|csv|xlsx)$/i;
const MAX_FILES = 200;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_ROWS = 20000;
const MAX_CHUNKS_PER_FILE = 5000;
const MAX_CELL_CHARS = 200;
const CHUNK_TARGET = 500;
const EXCERPT_CAP = 700;
const LIST_CAP = 50;

// ── 通用小工具 ──────────────────────────────────────────────

// 中文之间的排版空格（PDF/文档两端对齐常见）会破坏关键词匹配，入库前统一清掉
const CJK = '[\\u3000-\\u9fff\\uff00-\\uffef]';
const CJK_SPACE_RE = new RegExp(`(?<=${CJK})\\s+(?=${CJK})`, 'gu');

function normalizeCjk(s) {
  return s.replace(CJK_SPACE_RE, '');
}

function countOcc(hay, needle) {
  if (!needle) return 0;
  let n = 0; let i = 0;
  while ((i = hay.indexOf(needle, i)) !== -1) { n += 1; i += needle.length; }
  return n;
}

function truncate(s, cap) {
  return Array.from(s).length > cap ? Array.from(s).slice(0, cap).join('') + '…' : s;
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function fmtTime(ms) {
  const d = new Date(ms);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function xmlDecode(s) {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

// 文本解码：UTF-8 BOM / UTF-16LE BOM 优先；否则严格 UTF-8，失败按 GBK（记事本/Excel 导出的 ANSI 中文）。
function decodeText(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.toString('utf8', 3);
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { /* 不是 UTF-8 */ }
  try { return new TextDecoder('gbk').decode(buf); } catch { return buf.toString('utf8'); }
}

// ── CSV ─────────────────────────────────────────────────────

function parseCsv(text) {
  const s = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rows = []; let row = []; let cell = ''; let inQ = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQ) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cell += '"'; i += 1; } else { inQ = false; }
      } else { cell += ch; }
      continue;
    }
    if (ch === '"') { inQ = true; continue; }
    if (ch === ',') { row.push(cell); cell = ''; continue; }
    if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; continue; }
    cell += ch;
  }
  row.push(cell); rows.push(row);
  while (rows.length && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') rows.pop();
  return rows.slice(0, MAX_ROWS);
}

function csvDoc(name, text) {
  const table = parseCsv(text);
  const header = (table[0] || []).map((h, i) => (String(h).trim() || `列${i + 1}`));
  const chunks = [];
  for (let r = 1; r < table.length; r++) {
    const cells = table[r];
    if (!cells.some((c) => String(c).trim())) continue;
    const parts = [];
    for (let i = 0; i < header.length; i++) {
      const v = String(cells[i] ?? '').trim();
      if (v) parts.push(`${header[i]}: ${truncate(v, MAX_CELL_CHARS)}`);
    }
    if (!parts.length) continue;
    chunks.push({ ref: `第${r + 1}行`, text: normalizeCjk(parts.join('；')) });
    if (chunks.length >= MAX_CHUNKS_PER_FILE) break;
  }
  return { file: name, kind: 'csv', chunks };
}

// ── xlsx（极简 zip + SpreadsheetML）─────────────────────────

// 只解压需要的部件；xlsx 没有分卷/加密的普通文件都适用。
function readZipEntries(buf, wanted) {
  let eocd = -1;
  const low = Math.max(0, buf.length - 22 - 65536);
  for (let i = buf.length - 22; i >= low; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 xlsx 文件（找不到 zip 目录）');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const out = new Map();
  for (let n = 0; n < count && off + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    off += 46 + nameLen + extraLen + commentLen;
    if (!wanted(name)) continue;
    if (buf.length < localOff + 30 || buf.readUInt32LE(localOff) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(start, start + compSize);
    try {
      out.set(name, method === 0 ? Buffer.from(data) : inflateRawSync(data));
    } catch { /* 单个部件坏了就当没有 */ }
  }
  return out;
}

function collectT(xml) {
  let out = '';
  const re = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
  let m;
  while ((m = re.exec(xml))) out += xmlDecode(m[1]);
  return out;
}

function parseSharedStrings(xml) {
  const list = [];
  const re = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = re.exec(xml))) list.push(collectT(m[1]));
  return list;
}

// workbook.xml 的 r:id → 实际 sheet 文件路径（经 workbook.xml.rels）
function sheetNameMap(wbXml, relsXml) {
  const rel = new Map();
  if (relsXml) {
    const re = /<Relationship\b[^>]*>/g;
    let m;
    while ((m = re.exec(relsXml))) {
      const tag = m[0];
      const id = /\sid="([^"]+)"/i.exec(tag)?.[1];
      const target = /\starget="([^"]+)"/i.exec(tag)?.[1];
      if (!id || !target) continue;
      let full = target.replace(/^\//, '');
      if (!full.startsWith('xl/')) full = `xl/${full.replace(/^(\.\.\/)+/, '')}`;
      rel.set(id, full);
    }
  }
  const out = []; // [{path, name}]
  const re = /<sheet\b[^>]*>/g;
  let m;
  while ((m = re.exec(wbXml))) {
    const tag = m[0];
    const name = /\sname="([^"]*)"/.exec(tag)?.[1] ?? '';
    const rid = /\sr:id="([^"]+)"/.exec(tag)?.[1] ?? /\sid="([^"]+)"/.exec(tag)?.[1];
    const p = rid ? rel.get(rid) : null;
    if (p) out.push({ path: p, name: xmlDecode(name) });
  }
  return out;
}

function colIndex(ref) {
  const m = /^([A-Z]+)/.exec(ref || '');
  if (!m) return -1;
  let n = 0;
  for (const ch of m[1]) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function sheetRows(xml, shared) {
  const rows = [];
  const rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  let m;
  while ((m = rowRe.exec(xml)) && rows.length < MAX_ROWS) {
    const attrs = m[1] || '';
    const inner = m[2] || '';
    const rowNum = parseInt(/(?:\s|\br)="(\d+)"/.exec(attrs)?.[1] ?? '', 10);
    const cells = []; let seq = 0;
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let c;
    while ((c = cellRe.exec(inner))) {
      const cAttrs = c[1] || '';
      const cInner = c[2] || '';
      const idx = colIndex(/(?:\s|\br)="([A-Z]+\d+)"/.exec(cAttrs)?.[1] ?? '');
      const col = idx >= 0 ? idx : seq;
      seq = (idx >= 0 ? idx : seq) + 1;
      const t = /(?:\s|\bt)="(\w+)"/.exec(cAttrs)?.[1] ?? 'n';
      let text = '';
      if (t === 's') {
        const v = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(cInner);
        text = v ? (shared[parseInt(v[1].trim(), 10)] ?? '') : '';
      } else if (t === 'inlineStr') {
        text = collectT(cInner);
      } else {
        const v = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(cInner);
        text = v ? xmlDecode(v[1]) : '';
      }
      if (col >= cells.length) cells.length = col + 1;
      cells[col] = truncate(text, MAX_CELL_CHARS);
    }
    rows.push({ n: Number.isFinite(rowNum) ? rowNum : rows.length + 1, cells });
  }
  return rows;
}

function sheetDoc(name, entries, sheetPath, sheetLabel, shared) {
  const xml = entries.get(sheetPath)?.toString('utf8');
  if (!xml) return null;
  const rows = sheetRows(xml, shared);
  const headerRow = rows.find((r) => r.cells.some((c) => String(c).trim()));
  const header = (headerRow?.cells || []).map((h, i) => (String(h ?? '').trim() || `列${i + 1}`));
  const chunks = [];
  for (const row of rows) {
    if (row === headerRow) continue;
    if (!row.cells.some((c) => String(c ?? '').trim())) continue;
    const parts = [];
    for (let i = 0; i < header.length; i++) {
      const v = String(row.cells[i] ?? '').trim();
      if (v) parts.push(`${header[i]}: ${v}`);
    }
    if (!parts.length) continue;
    chunks.push({ ref: `${sheetLabel} 第${row.n}行`, text: normalizeCjk(parts.join('；')) });
    if (chunks.length >= MAX_CHUNKS_PER_FILE) break;
  }
  return { file: name, kind: 'xlsx', chunks, sheets: 1 };
}

function xlsxDoc(p, name, skipped) {
  const buf = fs.readFileSync(p);
  const entries = readZipEntries(buf, (n) =>
    n === 'xl/sharedStrings.xml' || n === 'xl/workbook.xml'
    || n === 'xl/_rels/workbook.xml.rels' || /^xl\/worksheets\/[^/]+\.xml$/.test(n));
  const shared = entries.has('xl/sharedStrings.xml') ? parseSharedStrings(entries.get('xl/sharedStrings.xml').toString('utf8')) : [];
  let sheets = [];
  if (entries.has('xl/workbook.xml')) {
    sheets = sheetNameMap(
      entries.get('xl/workbook.xml').toString('utf8'),
      entries.get('xl/_rels/workbook.xml.rels')?.toString('utf8'),
    );
  }
  // 兜底：rels 解不出来就按文件枚举，名字用 Sheet1、Sheet2…
  if (!sheets.length) {
    const paths = [...entries.keys()].filter((n) => /^xl\/worksheets\/[^/]+\.xml$/.test(n)).sort();
    sheets = paths.map((p2, i) => ({ path: p2, name: `Sheet${i + 1}` }));
  }
  let doc = null;
  let sheetCount = 0;
  for (const s of sheets) {
    const part = sheetDoc(name, entries, s.path, s.name, shared);
    if (!part) continue;
    sheetCount += 1;
    if (!doc) doc = { file: name, kind: 'xlsx', chunks: [], sheets: 0 };
    doc.chunks.push(...part.chunks);
    if (doc.chunks.length >= MAX_CHUNKS_PER_FILE) { doc.chunks.length = MAX_CHUNKS_PER_FILE; break; }
  }
  if (!doc) { skipped.push(`${name}（里面没有可读的工作表）`); return null; }
  doc.sheets = sheetCount;
  return doc;
}

// ── 纯文本切块 ──────────────────────────────────────────────

function textChunks(text) {
  const paras = text.split(/\n{2,}/).map((x) => normalizeCjk(x.replace(/[ \t]+\n/g, '\n').trim())).filter(Boolean);
  const chunks = [];
  let cur = '';
  const push = () => { if (cur.trim()) chunks.push({ ref: `第${chunks.length + 1}段`, text: cur.trim() }); cur = ''; };
  for (const p of paras) {
    if (chunks.length >= MAX_CHUNKS_PER_FILE) break;
    if (p.length > CHUNK_TARGET * 2) {
      push();
      let buf = '';
      for (const line of p.split('\n')) {
        if (buf && (buf + '\n' + line).length > CHUNK_TARGET) { chunks.push({ ref: `第${chunks.length + 1}段`, text: buf.trim() }); buf = ''; }
        buf += (buf ? '\n' : '') + line;
        if (chunks.length >= MAX_CHUNKS_PER_FILE) break;
      }
      if (buf.trim()) chunks.push({ ref: `第${chunks.length + 1}段`, text: buf.trim() });
      continue;
    }
    if (cur && (cur + '\n\n' + p).length > CHUNK_TARGET) push();
    cur = cur ? `${cur}\n\n${p}` : p;
  }
  push();
  return chunks.slice(0, MAX_CHUNKS_PER_FILE);
}

// ── 检索打分 ────────────────────────────────────────────────

const SPLIT_RE = /[\s，。？！、；：,.;:?!~·…\-—_"'“”‘’()（）[\]【】<>《》]+/u;

function cjkBigrams(term) {
  const out = [];
  const runs = term.match(/[0-9A-Za-z\u3400-\u9fff\uf900-\ufaffぁ-んァ-ヶー]+/gu) || [];
  for (const run of runs) {
    const chars = Array.from(run);
    if (chars.length < 2) continue;
    for (let i = 0; i < chars.length - 1; i++) out.push(chars[i] + chars[i + 1]);
  }
  return out;
}

function scoreText(text, needle, idf) {
  let s = 0;
  let present = 0;
  const total = Math.max(1, needle.bigrams.length);
  if (needle.phrase.length >= 2) {
    const occ = countOcc(text, needle.phrase);
    if (occ) s += (100 + Math.min(5, occ) * 10) * idf(`P:${needle.phrase}`);
  }
  for (const t of needle.terms) {
    const c = countOcc(text, t);
    if (c) s += Math.min(3, c) * 15 * idf(`T:${t}`);
  }
  for (const b of needle.bigrams) {
    if (text.includes(b)) { present += 1; s += 2 * idf(`B:${b}`); }
  }
  s += 30 * (present / total);
  return s;
}

// ── setup ───────────────────────────────────────────────────

export default {
  setup(ctx) {
    const dirOf = () => path.join(ctx.storage.dir, FILES_DIR);
    const cache = new Map(); // 绝对路径 -> { key: 'mtimeMs:size', doc }
    let dirReady = false;

    const PLACEHOLDER_TEXT = '把你要让 AI 查的资料文件（txt / md / csv / xlsx）放进这个文件夹就行，随时增删改，不用重启。\n'
      + '这个说明文件本身和以 ~$ 、. 开头的临时文件会被自动忽略；单个文件最大 8 MB，不支持图片。\n';

    function ensureDir() {
      if (dirReady) return true;
      try {
        fs.mkdirSync(dirOf(), { recursive: true });
        const ph = path.join(dirOf(), PLACEHOLDER);
        if (!fs.existsSync(ph)) fs.writeFileSync(ph, PLACEHOLDER_TEXT, 'utf8');
        dirReady = true;
        return true;
      } catch (e) {
        ctx.log.warn('资料库目录创建失败', e?.message);
        return false;
      }
    }

    function scanFiles() {
      if (!ensureDir()) return { names: [], missing: true };
      let names;
      try { names = fs.readdirSync(dirOf()); } catch { return { names: [], missing: true }; }
      const ok = names.filter((n) => SUPPORTED.test(n) && !n.startsWith('~$') && !n.startsWith('.') && n !== PLACEHOLDER)
        .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
      return { names: ok.slice(0, MAX_FILES), missing: false };
    }

    function loadDoc(full, name, skipped, budget) {
      let st;
      try { st = fs.statSync(full); } catch { skipped.push(`${name}（读不到）`); return null; }
      if (!st.isFile()) return null;
      if (st.size > MAX_FILE_BYTES) { skipped.push(`${name}（超过 8 MB）`); return null; }
      if (budget.total + st.size > MAX_TOTAL_BYTES) { skipped.push(`${name}（资料总量超限，没读）`); return null; }
      budget.total += st.size;
      const key = `${st.mtimeMs}:${st.size}`;
      const hit = cache.get(full);
      if (hit && hit.key === key) return hit.doc;
      let doc = null;
      try {
        const ext = path.extname(name).toLowerCase();
        if (ext === '.xlsx') doc = xlsxDoc(full, name, skipped);
        else if (ext === '.csv') doc = csvDoc(name, decodeText(fs.readFileSync(full)));
        else doc = { file: name, kind: ext === '.md' ? 'md' : 'txt', chunks: textChunks(decodeText(fs.readFileSync(full))) };
      } catch (e) {
        skipped.push(`${name}（解析失败：${truncate(String(e?.message || e), 60)}）`);
        return null;
      }
      if (doc && !doc.chunks.length) return doc; // 空文件也记录，list 里能看到
      if (doc) cache.set(full, { key, doc });
      if (cache.size > 400) cache.clear();
      return doc;
    }

    function gather() {
      const { names, missing } = scanFiles();
      const skipped = [];
      const docs = [];
      const budget = { total: 0 };
      for (const n of names) {
        const doc = loadDoc(path.join(dirOf(), n), n, skipped, budget);
        if (doc) docs.push(doc);
      }
      return { docs, skipped, missing };
    }

    function doSearch(query) {
      const norm = query.replace(/\s+/gu, ' ').trim();
      const terms = norm.split(SPLIT_RE).map((t) => t.trim().toLowerCase()).filter(Boolean);
      const phrase = norm.toLowerCase();
      const bigrams = [];
      for (const t of terms) bigrams.push(...cjkBigrams(t));
      const needle = { phrase, terms, bigrams };
      const { docs, skipped, missing } = gather();
      // IDF：先扫一遍统计词在多少个片段出现——越少见的命中越值钱（大库通用词不该淹没专有词）
      const all = [];
      for (const doc of docs) for (const chunk of doc.chunks) all.push(chunk.text.toLowerCase());
      const total = all.length || 1;
      const df = new Map();
      const bump = (k) => df.set(k, (df.get(k) || 0) + 1);
      for (const text of all) {
        if (phrase.length >= 2 && text.includes(phrase)) bump(`P:${phrase}`);
        for (const t of terms) if (t && text.includes(t)) bump(`T:${t}`);
        for (const b of new Set(bigrams)) if (text.includes(b)) bump(`B:${b}`);
      }
      const idf = (k) => Math.log(2 + total / (df.get(k) || 0.5));
      const hits = [];
      for (const doc of docs) {
        for (const chunk of doc.chunks) {
          const s = scoreText(chunk.text.toLowerCase(), needle, idf);
          if (s > 0) hits.push({ file: doc.file, kind: doc.kind, ref: chunk.ref, excerpt: truncate(chunk.text, EXCERPT_CAP), score: s });
        }
      }
      hits.sort((a, b) => b.score - a.score);
      const max = Math.max(1, Math.min(20, Number(ctx.config.get('maxResults')) || 6));
      const top = hits.slice(0, max);
      const fileCount = docs.length;
      const totalChunks = docs.reduce((n, d) => n + d.chunks.length, 0);
      let content;
      if (missing || fileCount === 0) {
        content = '资料库现在是空的——还没有往里面放文件（支持 txt / md / csv / xlsx）。';
      } else if (!top.length) {
        content = `资料库里没有命中「${truncate(query, 50)}」的内容（现有 ${fileCount} 个文件、共 ${totalChunks} 段资料）。可以换更短的关键词再试一次；如果库里确实没有，按平时的办法处理就好。`;
      } else {
        content = `资料库命中 ${top.length} 处${hits.length > top.length ? `（共 ${hits.length} 处，只列前 ${top.length}）` : ''}（扫描了 ${fileCount} 个文件）：\n\n`
          + top.map((h, i) => `【${i + 1}】${h.file} · ${h.ref}\n${h.excerpt}`).join('\n\n');
      }
      if (skipped.length) content += `\n\n（另有 ${skipped.length} 个文件没能读取：${skipped.slice(0, 5).join('、')}${skipped.length > 5 ? ' 等' : ''}）`;
      return {
        content,
        hits: top,
        matched: hits.length,
        libraryEmpty: Boolean(missing || fileCount === 0),
        scannedFiles: fileCount,
        totalChunks,
        skipped,
      };
    }

    function doList() {
      const { docs, skipped, missing } = gather();
      const totalChunks = docs.reduce((n, d) => n + d.chunks.length, 0);
      let content;
      if (missing || docs.length === 0) {
        content = '资料库里还没有文件。';
      } else {
        const shown = docs.slice(0, LIST_CAP);
        content = `资料库现有 ${docs.length} 个文件，共 ${totalChunks} 段资料：\n`
          + shown.map((d) => {
            const st = (() => { try { return fs.statSync(path.join(dirOf(), d.file)); } catch { return null; } })();
            const extra = d.kind === 'xlsx' ? `，${d.sheets} 个工作表` : '';
            return `- ${d.file}（${d.kind}${extra}，${d.chunks.length} 段${st ? `，改于 ${fmtTime(st.mtimeMs)}` : ''}）`;
          }).join('\n')
          + (docs.length > shown.length ? `\n…还有 ${docs.length - shown.length} 个文件没列出` : '');
      }
      if (skipped.length) content += `\n\n（另有 ${skipped.length} 个文件没能读取：${skipped.slice(0, 5).join('、')}${skipped.length > 5 ? ' 等' : ''}）`;
      return {
        content,
        files: docs.map((d) => ({ file: d.file, kind: d.kind, chunks: d.chunks.length, sheets: d.sheets || 0 })),
        totalChunks,
        skipped,
      };
    }

    const SEARCH_PARAMS = {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 100, description: '关键词或一句想查的问题' },
      },
      required: ['query'],
      additionalProperties: false,
    };

    ctx.registerTool({
      id: 'search',
      name: '查资料库',
      description: '在主人整理的本地资料库里按关键词检索（txt/md/csv/xlsx 文件）。要回忆主人交代过的事、核实细节、或对方问到可能是被整理过的内容时使用；返回命中的原文片段，由你自己判断是否适用。库里没有就按平时的方式处理。',
      category: 'query',
      params: SEARCH_PARAMS,
      handler(args, execution) {
        const query = String(args?.query ?? '').trim();
        if (!query) return { content: '要查的关键词是空的，得给个词或一句话。', isError: true };
        execution?.signal?.throwIfAborted();
        try { return doSearch(query); } catch (e) {
          if (execution?.signal?.aborted) throw e;
          ctx.log.warn('资料库检索失败', e?.message);
          return { content: `资料库这会儿读不了（${truncate(String(e?.message || e), 80)}），稍后再试。`, isError: true };
        }
      },
    });

    ctx.registerTool({
      id: 'list',
      name: '看资料库文件',
      description: '列出主人放进资料库的文件（文件名、类型、规模、最后修改时间）。想确认资料库里有什么、覆盖哪些方面时使用。',
      category: 'query',
      params: { type: 'object', properties: {}, additionalProperties: false },
      handler(args, execution) {
        execution?.signal?.throwIfAborted();
        try { return doList(); } catch (e) {
          if (execution?.signal?.aborted) throw e;
          ctx.log.warn('资料库列表失败', e?.message);
          return { content: `资料库这会儿读不了（${truncate(String(e?.message || e), 80)}），稍后再试。`, isError: true };
        }
      },
    });

    ensureDir();
    ctx.log.info('资料库技能已注册（检索 + 列表两个工具，不联网）');
  },
};
