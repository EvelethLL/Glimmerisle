// group-peek：群情报——只读查看群公告与群文件清单（不下载）。
// 背景：0.5 宿主没映射群公告/群文件动作（v04 对照表缺口），且 ctx.http 安全层默认拒绝回环地址，
// 但协议端（SnowLuma，OneBot v11 HTTP）本身支持：_get_group_notice / get_group_files_by_folder。
// 因此直接用全局 fetch 打本机 HTTP 接口（voice-note 用 undici 直连同一先例）；
// 令牌从宿主 data/config.json 的 onebot 段读取（ai-status 同款 fs.outsideNamespace 用法）。
// 令牌绝不写日志、不进工具输出、不进错误消息。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_HTTP_URL = 'http://127.0.0.1:3000';
const NOTICE_TEXT_CAP = 300;
const CONTENT_CAP = 3500;
const GROUP_ID_RE = /^\d{5,20}$/;

function countCap(s, cap) {
  return Array.from(String(s ?? '')).length > cap ? Array.from(String(s)).slice(0, cap).join('') + '…' : String(s ?? '');
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(1)} MB`;
}

function fmtDay(sec) {
  const d = new Date((Number(sec) || 0) * 1000);
  if (!Number.isFinite(d.getTime()) || d.getTime() <= 0) return '未知时间';
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 公告正文带 XML 实体（&#10; 换行等），洗成普通文本
function decodeNoticeText(s) {
  return String(s ?? '')
    .replace(/&#(\d+);/g, (_, d) => { try { return String.fromCodePoint(Number(d)); } catch { return ' '; } })
    .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/\r/g, '');
}

function findDataDir(ctx) {
  // 首选 storage.dir 的上两级（data/plugins/<id> → data）；找不到再从代码位置向上找（ai-status 同款兜底）
  const cands = [];
  try { cands.push(path.resolve(ctx.storage.dir, '..', '..')); } catch { /* storage 未就绪 */ }
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (let i = 2; i <= 5; i++) cands.push(path.resolve(here, ...Array.from({ length: i }, () => '..'), 'data'));
  } catch { /* import.meta 不可用 */ }
  for (const c of cands) {
    try { if (fs.existsSync(path.join(c, 'config.json'))) return c; } catch { /* 下一个 */ }
  }
  return null;
}

function readToken(dataDir) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    const ob = cfg.onebot ?? {};
    const token = String(ob.httpAccessToken ?? ob.accessToken ?? '').trim();
    return token || null;
  } catch { return null; }
}

function pickGroupId(args, execution) {
  const raw = String(args?.groupId ?? '').trim();
  if (raw) {
    if (!GROUP_ID_RE.test(raw)) return { error: `群号「${countCap(raw, 20)}」看着不像群号（应该是纯数字）。` };
    return { id: raw };
  }
  const chatKey = String(execution?.chatKey ?? '');
  if (chatKey.startsWith('group:')) {
    const id = chatKey.slice(6).trim();
    if (GROUP_ID_RE.test(id)) return { id };
  }
  return { error: '这个工具要在群聊里用（查当前群），或者告诉我要看哪个群（填群号）。' };
}

async function callOneBot(base, token, action, params, execution) {
  execution?.signal?.throwIfAborted();
  let res;
  try {
    res = await fetch(base.replace(/\/+$/, '') + '/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(params),
      signal: execution?.signal ? AbortSignal.any([execution.signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
    });
  } catch (e) {
    if (execution?.signal?.aborted) throw e;
    throw new Error('连不上协议端（' + countCap(String(e?.message || e), 60) + '），检查协议端和 HTTP 地址设置。');
  }
  let j = null;
  try { j = await res.json(); } catch { /* 非 JSON */ }
  if (res.status === 401 || j?.retcode === 1401) throw new Error('协议端说令牌不对：读不到 OneBot 令牌（宿主 data/config.json 的 onebot 段）或令牌已变更。');
  if (!res.ok || !j || j.retcode !== 0 || j.status === 'failed') {
    const wording = countCap(String(j?.wording ?? res.status ?? '未知错误'), 60);
    if (j?.retcode === 1404) throw new Error('协议端不支持这个查询（unknown action）。');
    throw new Error(`协议端返回异常（${wording}）。`);
  }
  return j.data;
}

export default {
  setup(ctx) {
    const cfgOf = () => ({
      base: String(ctx.config.get('httpUrl') || DEFAULT_HTTP_URL).trim() || DEFAULT_HTTP_URL,
      noticeCount: Math.max(1, Math.min(10, Number(ctx.config.get('noticeCount')) || 5)),
      fileCount: Math.max(10, Math.min(100, Number(ctx.config.get('fileCount')) || 30)),
    });

    const SCOPES = ['net.outbound', 'fs.outsideNamespace'];

    // 公共前置：解析群号 → 取令牌；所有可恢复失败都返回可读业务错误，不抛裸异常。
    async function prepare(args, execution) {
      const group = pickGroupId(args, execution);
      if (group.error) return { error: group.error };
      const dataDir = findDataDir(ctx);
      const token = dataDir ? readToken(dataDir) : null;
      if (!token) return { error: '读不到 OneBot 令牌（宿主 data/config.json 的 onebot 段），没法查协议端。' };
      return { id: group.id, token, cfg: cfgOf() };
    }

    const fail = (message) => ({ content: message, isError: true });

    ctx.registerTool({
      id: 'notice',
      name: '看群公告',
      description: '只读查看一个 QQ 群的群公告（最新几条，含发布人和日期）。群里有人聊到公告、或需要确认公告内容时使用；私聊里查其他群需填群号。',
      category: 'query',
      scopes: SCOPES,
      params: {
        type: 'object',
        properties: { groupId: { type: 'string', minLength: 5, maxLength: 20, description: '群号；在群聊里可省略（默认当前群）' } },
        additionalProperties: false,
      },
      async handler(args, execution) {
        execution?.signal?.throwIfAborted();
        try {
          const p = await prepare(args, execution);
          if (p.error) return fail(p.error);
          const data = await callOneBot(p.cfg.base, p.token, '_get_group_notice', { group_id: Number(p.id) }, execution);
          const list = (Array.isArray(data) ? data : []).slice().sort((a, b) => (Number(b.publish_time) || 0) - (Number(a.publish_time) || 0));
          if (!list.length) return { content: `群 ${p.id} 现在没有公告。`, groupId: p.id, notices: [] };
          const top = list.slice(0, p.cfg.noticeCount);
          const items = top.map((n, i) => `【${i + 1}】${fmtDay(n.publish_time)}（QQ ${n.sender_id ?? '?'}）\n${countCap(decodeNoticeText(n.message?.text), NOTICE_TEXT_CAP)}`);
          return {
            content: `群 ${p.id} 的公告，最新 ${top.length} 条${list.length > top.length ? `（共 ${list.length} 条）` : ''}：\n\n${items.join('\n\n')}`,
            groupId: p.id,
            notices: top.map((n) => ({ time: fmtDay(n.publish_time), senderId: String(n.sender_id ?? ''), text: countCap(decodeNoticeText(n.message?.text), NOTICE_TEXT_CAP) })),
          };
        } catch (e) {
          if (execution?.signal?.aborted) throw e;
          ctx.log.warn('群公告查询失败', e?.message);
          return fail(`群公告这会儿看不了：${countCap(String(e?.message || e), 100)}`);
        }
      },
    });

    ctx.registerTool({
      id: 'files',
      name: '看群文件',
      description: '只读查看一个 QQ 群的群文件清单：文件夹列表（带文件数）和最近上传的文件名/大小/上传者，不下载文件。群里有人聊到群文件、找资料时使用；私聊里查其他群需填群号。',
      category: 'query',
      scopes: SCOPES,
      params: {
        type: 'object',
        properties: {
          groupId: { type: 'string', minLength: 5, maxLength: 20, description: '群号；在群聊里可省略（默认当前群）' },
          folderId: { type: 'string', maxLength: 80, description: '文件夹 ID（先看根目录，想看某个文件夹里有什么时填）；省略看根目录' },
        },
        additionalProperties: false,
      },
      async handler(args, execution) {
        execution?.signal?.throwIfAborted();
        try {
          const p = await prepare(args, execution);
          if (p.error) return fail(p.error);
          const folderId = String(args?.folderId ?? '').trim().slice(0, 80) || '/';
          const data = await callOneBot(p.cfg.base, p.token, 'get_group_files_by_folder', { group_id: Number(p.id), folder_id: folderId }, execution);
          const folders = Array.isArray(data?.folders) ? data.folders : [];
          const files = (Array.isArray(data?.files) ? data.files : [])
            .slice().sort((a, b) => (Number(b.upload_time) || 0) - (Number(a.upload_time) || 0));
          if (!folders.length && !files.length) {
            return { content: `群 ${p.id}${folderId === '/' ? '' : '的这个文件夹'}里还没有文件。`, groupId: p.id, folderId, files: [], folders: [] };
          }
          const lines = [];
          lines.push(`群 ${p.id} 的群文件${folderId === '/' ? '（根目录）' : ''}：文件夹 ${folders.length} 个、文件 ${files.length} 个`);
          if (folders.length) {
            lines.push('');
            lines.push('文件夹：');
            for (const f of folders) lines.push(`- ${f.folder_name}（${f.total_file_count ?? '?'} 个文件${f.last_uploader_name ? `，最近 ${f.last_uploader_name}` : ''}）`);
          }
          const top = files.slice(0, p.cfg.fileCount);
          if (top.length) {
            lines.push('');
            lines.push(files.length > top.length ? `最近上传的 ${top.length} 个文件（共 ${files.length} 个）：` : '文件（按最近上传）：');
            for (const f of top) lines.push(`- ${f.file_name}（${fmtBytes(f.file_size)}，${f.uploader_name || '?'}，${fmtDay(f.upload_time)}）`);
          }
          let content = lines.join('\n');
          if (Array.from(content).length > CONTENT_CAP) {
            content = countCap(content, CONTENT_CAP) + '\n……（清单太长，就列到这里；想要更具体的可以换个文件夹或关键词再查）';
          }
          return {
            content,
            groupId: p.id,
            folderId,
            folders: folders.map((f) => ({ folderId: String(f.folder_id ?? ''), name: String(f.folder_name ?? ''), count: Number(f.total_file_count) || 0 })),
            files: top.map((f) => ({ name: String(f.file_name ?? ''), size: fmtBytes(f.file_size), uploader: String(f.uploader_name ?? ''), time: fmtDay(f.upload_time) })),
            totalFiles: files.length,
          };
        } catch (e) {
          if (execution?.signal?.aborted) throw e;
          ctx.log.warn('群文件查询失败', e?.message);
          return fail(`群文件这会儿看不了：${countCap(String(e?.message || e), 100)}`);
        }
      },
    });

    ctx.log.info('群情报技能已注册（公告 + 文件两个只读工具）');
  },
};
