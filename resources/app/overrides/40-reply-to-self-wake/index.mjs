// 引用回复机器人自己时（不 @ 也能）唤醒：
// 组合层组件（docs/architecture-composition.md §2，version:2 wrap，order:40）。
// 通过 wrapIngest 在入库前核验被引用消息是否由机器人自己发出（src.self === true && !src.recalled），
// 绝不依赖昵称文本；引用别人、缺失、已撤回或显式 @ 其他人时保守放行原判定。
import { wrapMethods } from '../../src/kernel/composition-methods.js';

export function isReplyToSelfCandidate(entry, { store, chatKey, selfId } = {}) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.isPoke === true) return false;
  if (entry.atMe === true) return false;
  if (selfId != null && selfId !== '' && String(entry.senderId ?? '') === String(selfId)) return false;
  if (Array.isArray(entry.atNames) && entry.atNames.length > 0) return false;
  if (/\[CQ:at\b/i.test(String(entry.text ?? ''))) return false;
  if (!entry.reply || entry.reply.mid == null) return false;

  const src = store?.findByMid?.(chatKey, entry.reply.mid);
  return Boolean(src && src.self === true && !src.recalled);
}

export function wrapIngest(previousFactory) {
  return (options = {}) => {
    if (options?.store && typeof options.store.appendIncoming === 'function') {
      const wrappedStore = wrapMethods(options.store, {
        appendIncoming(next, chatKey, entry) {
          const selfId = typeof options.selfIdOf === 'function' ? options.selfIdOf() : null;
          if (isReplyToSelfCandidate(entry, { store: options.store, chatKey, selfId })) {
            const patched = {
              ...entry,
              atMe: true,
              reply: { ...entry.reply, toSelf: true },
            };
            return next(chatKey, patched);
          }
          return next(chatKey, entry);
        },
      });
      return previousFactory({ ...options, store: wrappedStore });
    }
    return previousFactory(options);
  };
}

export function wrapWakeResolve(previousResolve) {
  return function resolveWake(params = {}) {
    const { entry, cfg, isPrivate } = params;
    if (entry?.isPoke === true) {
      return previousResolve(params);
    }
    if (entry?.reply?.toSelf === true) {
      if (isPrivate && cfg?.commandMuteTier !== 1) {
        return previousResolve(params);
      }
      const rawTier = Number(cfg?.contextTier);
      const configured = Number.isFinite(rawTier)
        ? Math.min(4, Math.max(1, Math.round(rawTier)))
        : 4;
      const tier = cfg?.commandMuteTier === 1 ? 1 : configured;
      if (tier === 4) {
        return previousResolve(params);
      }
      return { shouldRespond: true, tier, reason: '回复我' };
    }
    return previousResolve(params);
  };
}
