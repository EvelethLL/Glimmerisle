// 拍一拍不唤醒（省 token）：戳一戳事件不再触发模型回合。
// 组合层组件（docs/architecture-composition.md §2，version:1 replace）：
// 替换 core.wake.resolve，除拍一拍外的一切唤醒判定原样委托出厂实现。
// 出厂行为对照：src/kernel/wake.js 把「拍我」定为与 @ 同级的轻量召唤（不分档位必响应），
// 且没有设置开关，故走组合层拦截。拍一拍条目仍会入库留档，只是不再唤起模型。
import { resolveContextTier } from '../../src/kernel/wake.js';

const clampTier = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(4, Math.max(1, Math.round(n))) : 4;
};

export function wakeResolve({ entry, cfg, isPrivate, roll } = {}) {
  if (entry?.isPoke === true) {
    return { shouldRespond: false, tier: clampTier(cfg?.contextTier), reason: '拍一拍不唤醒（组合层拦截）' };
  }
  return resolveContextTier({ entry, cfg, isPrivate, roll });
}

export default wakeResolve;
