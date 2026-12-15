// sticker-collector：表情收藏家（插件版）——把聊天里看到的图片收进宿主本地表情库（data/stickers.json + data/sticker-images/），
// 并提供左侧控制台管理面板用于预览、编辑备注与删除 AI 收藏的表情。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const IMAGE_LIMIT = 10 * 1024 * 1024; // 单张图片下载上限
const DAILY_KEY = 'dailyCount';
const PINNED_KEY = 'pinnedIds';
const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const VALID_EXTS = Object.keys(MIME_BY_EXT);

function detectImageExt(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return '.png';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return '.png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return '.jpg';
  if (buffer.toString('latin1', 0, 3) === 'GIF') return '.gif';
  if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') return '.webp';
  return '.png';
}

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function labelOf(purpose, note) {
  return [purpose, note].map((s) => String(s ?? '').trim()).filter(Boolean).join('｜').slice(0, 300);
}

function parseRawMessageId(raw) {
  const s = String(raw ?? '').trim().replace(/^(?:记录\s*[:：]\s*|#)/, '').trim();
  if (!/^-?\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

function isAiSticker(entry) {
  return Boolean(entry && typeof entry === 'object' && entry.id && entry.source === 'ai' && !entry.emojiId);
}

function isInsideDir(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return Boolean(rel && rel !== '.' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function safeFileIfRegularInDir(imagesDir, candidate) {
  if (!candidate || typeof candidate !== 'string') return null;
  const resolved = path.resolve(candidate);
  if (!isInsideDir(imagesDir, resolved)) return null;
  try {
    const stat = fs.lstatSync(resolved);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    return resolved;
  } catch {
    return null;
  }
}

function resolveLocalImagePath(entry, imagesDir) {
  if (!entry || !imagesDir) return null;
  const candidates = [];
  if (typeof entry.localFile === 'string' && entry.localFile.trim()) {
    const raw = entry.localFile.trim();
    if (/^file:/i.test(raw)) {
      try {
        const p = fileURLToPath(raw);
        candidates.push(p);
        candidates.push(path.join(imagesDir, path.basename(p)));
      } catch { /* ignore malformed file URL */ }
    } else {
      candidates.push(raw);
      candidates.push(path.join(imagesDir, path.basename(raw)));
    }
  }
  const safeId = String(entry.id ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (safeId) {
    for (const ext of VALID_EXTS) candidates.push(path.join(imagesDir, `${safeId}${ext}`));
  }
  for (const candidate of candidates) {
    const hit = safeFileIfRegularInDir(imagesDir, candidate);
    if (hit) return hit;
  }
  return null;
}

function readStickersJson(stickersFile) {
  try {
    const raw = fs.readFileSync(stickersFile, 'utf8');
    const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const parsed = JSON.parse(clean);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
}

function readPromptMaxStickers(dataDir) {
  try {
    const raw = fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8');
    const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const cfg = JSON.parse(clean);
    const val = Number(cfg?.sticker?.promptMaxStickers);
    if (Number.isFinite(val) && val > 0) return Math.max(1, Math.min(30, Math.floor(val)));
  } catch { /* ignore */ }
  return 10;
}

function normalizePinnedIds(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((x) => String(x ?? '').trim()).filter(Boolean))];
}

function applyPinnedOrder(allEntries, pinnedIds) {
  const byId = new Map();
  for (const e of allEntries) {
    if (isAiSticker(e)) byId.set(String(e.id), e);
  }
  const validPinned = normalizePinnedIds(pinnedIds).filter((id) => byId.has(id));
  const pinnedSet = new Set(validPinned);
  const pinnedItems = validPinned.map((id) => byId.get(id));
  const restItems = allEntries.filter((e) => !pinnedSet.has(String(e?.id ?? '')));
  const reordered = [...pinnedItems, ...restItems];
  const changed = reordered.length !== allEntries.length
    || reordered.some((item, idx) => String(item?.id ?? '') !== String(allEntries[idx]?.id ?? ''));
  return { reordered, validPinned, changed };
}

function writeStickersJsonAtomic(stickersFile, entries) {
  fs.mkdirSync(path.dirname(stickersFile), { recursive: true });
  const tmp = `${stickersFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(entries, null, 2), 'utf8');
    fs.renameSync(tmp, stickersFile);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* 已提交或尚未写入 */ }
  }
}

export default {
  async setup(ctx) {
    let writeTail = Promise.resolve();
    const withWriteLock = (fn) => {
      const next = writeTail.then(fn, fn);
      writeTail = next.catch(() => {});
      return next;
    };

    const resolvePaths = () => {
      const ownDir = String(ctx.storage?.dir || '').trim();
      if (!ownDir) throw new Error('插件存储目录尚未就绪');
      const dataDir = path.resolve(ownDir, '..', '..');
      return {
        dataDir,
        stickersFile: path.join(dataDir, 'stickers.json'),
        imagesDir: path.join(dataDir, 'sticker-images'),
      };
    };

    ctx.registerTool({
      id: 'save',
      name: '收藏这张图',
      category: 'sticker',
      description: '把聊天里某条消息中的图片收进自己的表情收藏夹（本地库）。看到喜欢的图/表情包想保存时使用：提供那条消息的 #id（聊天记录行首的数字）、给图起的短名字，可选用途标签。同一张图重复收藏只更新名字，不会重复占空间。',
      scopes: ['net.outbound', 'data.sessions.read', 'fs.outsideNamespace'],
      params: {
        type: 'object',
        properties: {
          messageId: { type: ['number', 'string'], description: '消息 #id（聊天记录里那行开头的 #数字）' },
          name: { type: 'string', minLength: 1, maxLength: 24, description: '给这张图起的短名（如"猫猫举牌"）' },
          purpose: { type: 'string', minLength: 1, maxLength: 12, description: '用途标签：卖萌/安慰/搞笑/开心/难过/吐槽/自用 等' },
          note: { type: 'string', maxLength: 100, description: '补充说明（可省）' },
          imageIndex: { type: 'integer', minimum: 1, maximum: 9, description: '一条消息有多张图时选第几张（默认第 1 张）' },
        },
        required: ['messageId', 'name'],
        additionalProperties: false,
      },
      handler: async (args, execution) => {
        const signal = execution.signal;
        try {
          if (!execution.chatKey) return { ok: false, error: '当前调用不在聊天里，收不了（在聊天中看到图时再收）' };
          const store = execution.store;
          if (!store || typeof store.findByMid !== 'function') return { ok: false, error: '当前环境访问不到消息记录，暂时收不了' };
          const stickers = execution.stickers;
          if (!stickers || typeof stickers.collect !== 'function') return { ok: false, error: '当前环境访问不到表情库，暂时收不了' };
          const reader = execution.mediaReader;
          if (!reader || typeof reader.image !== 'function') return { ok: false, error: '图片读取服务未装配，暂时收不了' };
          signal?.throwIfAborted();

          const mid = parseRawMessageId(args.messageId);
          if (mid === null) return { ok: false, error: `消息 id 不对：${args.messageId}（应为聊天记录行首的 #数字）` };
          let m = await store.findByMid(execution.chatKey, mid);
          if (!m && mid > 0 && typeof store.recent === 'function') {
            try {
              const recent = (await store.recent(execution.chatKey, 1000)) ?? [];
              m = recent.find((x) => !x?.recalled && x?.id === mid) ?? null;
            } catch { /* ignore */ }
          }
          if (!m) {
            let hint = '';
            try {
              const recent = ((await store.recent(execution.chatKey, 20)) ?? []).filter((x) => x?.mid != null).slice(-8);
              if (recent.length) hint = `（最近可见的 #id：${recent.map((x) => `#${x.mid}`).join('、')}）`;
            } catch { /* 最近列表拿不到就算了 */ }
            return { ok: false, error: `在当前会话找不到消息 ${args.messageId}。${hint}` };
          }
          const images = (m.media ?? []).filter((x) => x?.kind === 'image' && (x.url || x.file));
          if (images.length === 0) return { ok: false, error: '这条消息里没有可保存的图片' };
          const img = images[Math.min(images.length, Math.max(1, Number(args.imageIndex) || 1)) - 1];
          signal?.throwIfAborted();

          const data = await reader.image(
            { ...(img.url ? { url: img.url } : {}), ...(img.file ? { file: img.file } : {}) },
            { signal, maxBytes: IMAGE_LIMIT },
          );
          const buffer = data?.buffer;
          if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { ok: false, error: '图片下载失败，原链接可能已过期，这张收不了了' };
          signal?.throwIfAborted();

          const album = (await stickers.all()) ?? [];
          const maxAlbum = Math.max(10, Number(ctx.config.get('maxAlbum')) || 500);
          const maxPerDay = Math.max(1, Number(ctx.config.get('maxPerDay')) || 30);
          const md5 = crypto.createHash('md5').update(buffer).digest('hex').toUpperCase();
          const existing = album.find((x) => x?.md5 === md5);
          const name = String(args.name).trim().slice(0, 24) || '未命名';
          const label = labelOf(args.purpose, args.note);

          if (!existing) {
            if (album.length >= maxAlbum) return { ok: false, error: `收藏夹满了（上限 ${maxAlbum} 张），先清理再收吧` };
            const daily = ctx.storage.get(DAILY_KEY);
            const used = daily?.date === todayKey() ? Number(daily.count) || 0 : 0;
            if (used >= maxPerDay) return { ok: false, error: `今天已经收了 ${used} 张，到每日上限（${maxPerDay}）了，明天再收吧` };
            ctx.storage.set(DAILY_KEY, { date: todayKey(), count: used + 1 });
          }

          const ext = detectImageExt(buffer);
          if (existing) {
            await stickers.collect({ id: existing.id, buffer, ext, desc: name, url: img.url || existing.url || '' });
            if (label) await stickers.note(existing.id, label);
            return { ok: true, content: `这张已经在收藏夹里了（${existing.desc || existing.id}），名字已更新为「${name}」，没有重复占空间`, id: existing.id, name, duplicate: true };
          }
          const id = `ai_${Date.now().toString(36)}`;
          await stickers.collect({ id, buffer, ext, desc: name, url: img.url || '', source: 'ai' });
          if (label) await stickers.note(id, label);
          const multi = images.length > 1 && !args.imageIndex ? `（这条消息有 ${images.length} 张图，保存了第 1 张；要选别的在调用时加 imageIndex）` : '';
          return { ok: true, content: `已收进收藏夹：「${name}」${label ? `（${label}）` : ''}。想发表情时用 list_stickers 查、send_sticker 发。${multi}`, id, name };
        } catch (err) {
          if (execution.signal?.aborted || ctx.lifecycle.signal.aborted) throw err;
          ctx.log.warn('收藏图片失败', err?.message ?? err);
          return { ok: false, error: `收藏失败：${err?.message ?? err}` };
        }
      },
    });

    ctx.registerTool({
      id: 'album',
      name: '管理表情收藏夹',
      category: 'sticker',
      description: '查看、预览、置顶常驻池、修改备注或删除本地 AI 收藏的表情（供表情收藏家面板及整理收藏夹使用；不影响 QQ 账号收藏）。',
      scopes: ['fs.outsideNamespace'],
      params: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'image', 'delete', 'note', 'pin'], description: '操作类型：list/image/delete/note/pin' },
          query: { type: 'string', maxLength: 100, description: '搜索关键字（list 可选）' },
          id: { type: 'string', maxLength: 128, description: '单个表情 ID（note/image/delete/pin 可用）' },
          ids: { type: 'array', items: { type: 'string', maxLength: 128 }, maxItems: 200, description: '多个表情 ID（image/delete/pin 可用）' },
          pinned: { type: 'boolean', description: 'pin 操作：true 置顶进常驻池，false 取消置顶' },
          desc: { type: 'string', maxLength: 24, description: '新名字（note 可选）' },
          localNote: { type: 'string', maxLength: 300, description: '新用途/备注（note 可选）' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      handler: async (args, execution) => {
        execution.signal?.throwIfAborted();
        try {
          const { dataDir, stickersFile, imagesDir } = resolvePaths();
          const action = args.action;

          if (action === 'list') {
            const allEntries = readStickersJson(stickersFile);
            const promptMaxStickers = readPromptMaxStickers(dataDir);
            const rankById = new Map();
            allEntries.forEach((e, idx) => {
              if (e?.id) rankById.set(String(e.id), idx + 1);
            });
            const storedPinned = normalizePinnedIds(ctx.storage.get(PINNED_KEY));
            const aiEntries = allEntries.filter(isAiSticker);
            const aiIdSet = new Set(aiEntries.map((e) => String(e.id)));
            const pinnedSet = new Set(storedPinned.filter((id) => aiIdSet.has(id)));
            const query = String(args.query ?? '').trim().toLowerCase();
            const filtered = query
              ? aiEntries.filter((e) => `${e.id ?? ''} ${e.desc ?? ''} ${e.localNote ?? ''} ${(e.tags ?? []).join(' ')}`.toLowerCase().includes(query))
              : aiEntries;
            const items = filtered
              .map((e) => {
                const id = String(e.id);
                const filePath = resolveLocalImagePath(e, imagesDir);
                let fileSize = 0;
                if (filePath) {
                  try { fileSize = fs.statSync(filePath).size; } catch { fileSize = 0; }
                }
                const ext = filePath ? path.extname(filePath).toLowerCase() : path.extname(String(e.localFile ?? '')).toLowerCase();
                const promptRank = rankById.get(id) ?? 999999;
                return {
                  id,
                  desc: String(e.desc ?? ''),
                  localNote: String(e.localNote ?? ''),
                  useCount: Number(e.useCount) || 0,
                  lastUsedAt: e.lastUsedAt ?? null,
                  createdAt: e.createdAt ?? null,
                  updatedAt: e.updatedAt ?? null,
                  fileName: filePath ? path.basename(filePath) : (e.localFile ? path.basename(String(e.localFile)) : ''),
                  fileSize,
                  ext: VALID_EXTS.includes(ext) ? ext : '',
                  hasLocalFile: Boolean(filePath),
                  pinned: pinnedSet.has(id),
                  promptRank,
                  inPrompt: promptRank <= promptMaxStickers,
                };
              })
              .sort((a, b) => a.promptRank - b.promptRank);

            const daily = ctx.storage.get(DAILY_KEY);
            const dailyUsed = daily?.date === todayKey() ? Number(daily.count) || 0 : 0;
            const inPromptCount = aiEntries.filter((e) => (rankById.get(String(e.id)) ?? 999999) <= promptMaxStickers).length;
            return {
              ok: true,
              content: `共 ${aiEntries.length} 张 AI 收藏表情（常驻前 ${promptMaxStickers} 张，已置顶 ${pinnedSet.size} 张）`,
              items,
              totalAiCount: aiEntries.length,
              pinnedCount: pinnedSet.size,
              promptMaxStickers,
              inPromptCount,
              maxAlbum: Math.max(10, Number(ctx.config.get('maxAlbum')) || 500),
              dailyUsed,
              maxPerDay: Math.max(1, Number(ctx.config.get('maxPerDay')) || 30),
            };
          }

          if (action === 'image') {
            const wantIds = [...new Set([...(Array.isArray(args.ids) ? args.ids : []), ...(args.id ? [args.id] : [])].map((x) => String(x).trim()).filter(Boolean))].slice(0, 12);
            if (wantIds.length === 0) return { ok: false, error: '请提供至少一个表情 id' };
            const allEntries = readStickersJson(stickersFile);
            const byId = new Map(allEntries.filter(isAiSticker).map((e) => [String(e.id), e]));
            const images = [];
            let totalBytes = 0;
            for (const id of wantIds) {
              execution.signal?.throwIfAborted();
              const entry = byId.get(id);
              if (!entry) { images.push({ id, missing: true, error: '不存在或非 AI 收藏' }); continue; }
              const filePath = resolveLocalImagePath(entry, imagesDir);
              if (!filePath) { images.push({ id, missing: true, error: '本地图片文件缺失' }); continue; }
              const buf = fs.readFileSync(filePath);
              if (images.length > 0 && totalBytes + buf.length > 14 * 1024 * 1024) break;
              totalBytes += buf.length;
              const ext = path.extname(filePath).toLowerCase();
              const mime = MIME_BY_EXT[ext] ?? 'image/png';
              images.push({
                id,
                fileName: path.basename(filePath),
                mime,
                bytes: buf.length,
                dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
              });
            }
            return { ok: true, images };
          }

          if (action === 'delete') {
            const targetIds = new Set([...(Array.isArray(args.ids) ? args.ids : []), ...(args.id ? [args.id] : [])].map((x) => String(x).trim()).filter(Boolean));
            if (targetIds.size === 0) return { ok: false, error: '请选择要删除的表情' };
            return await withWriteLock(() => {
              const allEntries = readStickersJson(stickersFile);
              const toDelete = allEntries.filter((e) => targetIds.has(String(e.id)) && isAiSticker(e));
              const deletedSet = new Set(toDelete.map((e) => String(e.id)));
              if (deletedSet.size === 0) {
                return { ok: false, error: '未找到可删除的 AI 收藏表情' };
              }
              const remaining = allEntries.filter((e) => !deletedSet.has(String(e.id)));
              const filesToRemove = [];
              for (const entry of toDelete) {
                const filePath = resolveLocalImagePath(entry, imagesDir);
                if (filePath) filesToRemove.push(filePath);
              }
              writeStickersJsonAtomic(stickersFile, remaining);
              const nextPinned = normalizePinnedIds(ctx.storage.get(PINNED_KEY)).filter((id) => !deletedSet.has(id));
              ctx.storage.set(PINNED_KEY, nextPinned);
              const deletedFiles = [];
              for (const fp of new Set(filesToRemove)) {
                try {
                  fs.unlinkSync(fp);
                  deletedFiles.push(path.basename(fp));
                } catch (err) {
                  if (err?.code !== 'ENOENT') ctx.log.warn(`删除本地表情文件失败(${path.basename(fp)})：${err?.message ?? err}`);
                }
              }
              const deletedIds = [...deletedSet];
              const skippedIds = [...targetIds].filter((id) => !deletedSet.has(id));
              const remainingAiCount = remaining.filter(isAiSticker).length;
              return {
                ok: true,
                content: `已删除 ${deletedIds.length} 个表情`,
                deletedIds,
                deletedFiles,
                skippedIds,
                remainingAiCount,
              };
            });
          }

          if (action === 'note') {
            const id = String(args.id ?? '').trim();
            if (!id) return { ok: false, error: '请提供表情 id' };
            return await withWriteLock(() => {
              const allEntries = readStickersJson(stickersFile);
              const target = allEntries.find((e) => String(e.id) === id && isAiSticker(e));
              if (!target) return { ok: false, error: `找不到 AI 收藏表情 ${id}` };
              if (args.desc !== undefined) {
                const trimmed = String(args.desc).trim().slice(0, 24);
                if (!trimmed) return { ok: false, error: '表情名字不能为空' };
                target.desc = trimmed;
              }
              if (args.localNote !== undefined) {
                target.localNote = String(args.localNote).trim().slice(0, 300);
              }
              target.updatedAt = new Date().toISOString();
              writeStickersJsonAtomic(stickersFile, allEntries);
              return {
                ok: true,
                content: `已更新「${target.desc || target.id}」`,
                item: { id: target.id, desc: target.desc, localNote: target.localNote, updatedAt: target.updatedAt },
              };
            });
          }

          if (action === 'pin') {
            const wantPin = args.pinned !== false;
            const targetIds = [...new Set([...(Array.isArray(args.ids) ? args.ids : []), ...(args.id ? [args.id] : [])].map((x) => String(x).trim()).filter(Boolean))];
            if (targetIds.length === 0) return { ok: false, error: '请选择要操作的表情' };
            return await withWriteLock(() => {
              const allEntries = readStickersJson(stickersFile);
              const aiIdSet = new Set(allEntries.filter(isAiSticker).map((e) => String(e.id)));
              const validTargets = targetIds.filter((id) => aiIdSet.has(id));
              if (validTargets.length === 0) return { ok: false, error: '未找到可操作的 AI 收藏表情' };
              const currentPinned = normalizePinnedIds(ctx.storage.get(PINNED_KEY)).filter((id) => aiIdSet.has(id));
              let nextPinned;
              if (wantPin) {
                const existingSet = new Set(currentPinned);
                nextPinned = [...currentPinned, ...validTargets.filter((id) => !existingSet.has(id))];
              } else {
                const removeSet = new Set(validTargets);
                nextPinned = currentPinned.filter((id) => !removeSet.has(id));
              }
              const { reordered, validPinned, changed } = applyPinnedOrder(allEntries, nextPinned);
              ctx.storage.set(PINNED_KEY, validPinned);
              if (changed) writeStickersJsonAtomic(stickersFile, reordered);
              const promptMaxStickers = readPromptMaxStickers(dataDir);
              return {
                ok: true,
                content: wantPin
                  ? `已置顶 ${validTargets.length} 个表情到常驻池（当前已置顶 ${validPinned.length} / 常驻上限 ${promptMaxStickers} 张）`
                  : `已取消置顶 ${validTargets.length} 个表情（当前已置顶 ${validPinned.length} 张）`,
                pinned: wantPin,
                updatedIds: validTargets,
                pinnedIds: validPinned,
                pinnedCount: validPinned.length,
                promptMaxStickers,
              };
            });
          }

          return { ok: false, error: `不支持的操作：${action}` };
        } catch (err) {
          if (execution.signal?.aborted || ctx.lifecycle.signal.aborted) throw err;
          ctx.log.warn('管理表情收藏夹失败', err?.message ?? err);
          return { ok: false, error: `操作失败：${err?.message ?? err}` };
        }
      },
    });

    try {
      await ctx.ui.panel.register({ id: 'sticker_collector_panel', title: '表情收藏家', entry: 'index.html' });
      ctx.log.info('表情收藏家：管理面板已注册');
    } catch (err) {
      ctx.log.info(`表情收藏家：面板未注册（${err?.message ?? err}），收藏工具不受影响`);
    }

    ctx.log.info('表情收藏家就绪（收藏这张图 + 管理面板）');
  },
};
