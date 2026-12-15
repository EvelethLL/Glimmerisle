// Versioned historical data snapshot for the core A-6 price exception.
// Pruned to canonical model IDs aligned with models.dev so remote syncing cleanly supersedes every entry.
function freeze(value) { for (const item of Object.values(value)) if (item && typeof item === 'object') freeze(item); return Object.freeze(value); }
export const BUILTIN_PRICE_SNAPSHOT = freeze({
  "version": "develop-v0.4-20261014-f605221cca8b",
  "historical": true,
  "capturedAt": "2026-10-14",
  "sourceFile": "develop/src/model-prices.js",
  "sourceSha256": "f605221cca8b9da95cefbcd4299f3c36da6da8a40f1de5c497f32720e396badd",
  "sourceHeaderReviewedAt": "2026-09-03",
  "sourceIncludesLaterNotesThrough": "2026-09-11",
  "currency": "CNY",
  "unit": "per-million-tokens",
  "sourceUsdToCny": 7.2,
  "notice": "Historical source snapshot pruned to canonical models.dev-aligned model IDs (unmatched/non-standard aliases removed)."
});
export const BUILTIN_MODEL_PRICES = freeze({
  "deepseek-flash": {
    "in": 1,
    "out": 4,
    "cached": 0.02,
    "peak": {
      "in": 2,
      "out": 8,
      "cached": 0.04
    },
    "image": {
      "mode": "capped",
      "maxTokensPerImage": 1024,
      "note": "自动缩放到约 1300×1300 等效总像素后封顶 1024 token/张（实测 420×160≈188、800×800≈432、≥2048²≈1004）；detail=low 缩到 512×512 更省"
    },
    "note": "闲时价；高峰翻倍；DeepSeek-V4.1-Flash；支持思考/非思考双模式、图片理解、工具调用、JSON 输出；1M 上下文 / 384K 输出",
    "src": "official"
  },
  "deepseek-v4-flash": {
    "in": 1,
    "out": 4,
    "cached": 0.02,
    "peak": {
      "in": 2,
      "out": 8,
      "cached": 0.04
    },
    "image": {
      "mode": "capped",
      "maxTokensPerImage": 1024,
      "note": "同 deepseek-flash：缩放后封顶 1024 token/张"
    },
    "note": "旧模型名（底座已下线，由 V4.1-Flash 承接），按 Flash 价计费；图片/工具/JSON 均可用",
    "src": "official"
  },
  "deepseek-v4-flash-vision-exp": {
    "in": 1,
    "out": 4,
    "cached": 0.02,
    "peak": {
      "in": 2,
      "out": 8,
      "cached": 0.04
    },
    "image": {
      "mode": "capped",
      "maxTokensPerImage": 1024,
      "note": "同 deepseek-flash：缩放后封顶 1024 token/张"
    },
    "note": "旧视觉模型名（已下线，由 V4.1-Flash 承接），按 Flash 价计费",
    "src": "official"
  },
  "deepseek-v4-flash-0731": {
    "in": 1,
    "out": 4,
    "cached": 0.02,
    "peak": {
      "in": 2,
      "out": 8,
      "cached": 0.04
    },
    "note": "闲时价；高峰翻倍；日期快照版，无图片输入",
    "src": "official"
  },
  "deepseek-v4-pro": {
    "in": 4.5,
    "out": 13.5,
    "cached": 0.15,
    "peak": {
      "in": 9,
      "out": 27,
      "cached": 0.3
    },
    "note": "闲时价；高峰翻倍；纯文本（实测带图回\"无法查看图片\"）；⚠️ 2026-09-14 12:00 后路由到 V4.1-Flash 并按 Flash 价计费",
    "src": "official"
  },
  "glm-5.3": {
    "in": 8,
    "out": 28,
    "cached": 2,
    "note": "1M 上下文；缓存存储限时免费",
    "src": "official"
  },
  "glm-5.3-flash": {
    "in": 0.4,
    "out": 1.4,
    "cached": 0.115,
    "note": "促销价；原价 0.8/1.4/0.23（输入与缓存五折，输出不打折）",
    "src": "official"
  },
  "glm-5.2": {
    "in": 8,
    "out": 28,
    "cached": 2,
    "note": "1M 上下文",
    "src": "official"
  },
  "glm-5.1": {
    "in": 6,
    "out": 24,
    "cached": 1.3,
    "note": "≤32K 档；>32K 为 8/28/2",
    "src": "official"
  },
  "glm-5": {
    "in": 4,
    "out": 18,
    "cached": 1,
    "note": "≤32K 档；>32K 为 6/22/1.5",
    "src": "official"
  },
  "glm-5v-turbo": {
    "in": 5,
    "out": 22,
    "cached": 1.2,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "多模态；>32K 为 7/26/1.8",
    "src": "official"
  },
  "glm-4.7": {
    "in": 2,
    "out": 8,
    "cached": 0.4,
    "note": "≤32K 且输出<0.2K；其余档更高",
    "src": "official"
  },
  "glm-4.7-flashx": {
    "in": 0.5,
    "out": 3,
    "cached": 0.1,
    "note": "200K 上下文",
    "src": "official"
  },
  "glm-4.6": {
    "in": 4,
    "out": 16,
    "cached": 0.8,
    "note": "按 4.7 同档近似",
    "src": "official"
  },
  "glm-4.5": {
    "in": 4,
    "out": 16,
    "cached": 0.8,
    "note": "按 4.7 同档近似",
    "src": "official"
  },
  "glm-4.5-air": {
    "in": 0.8,
    "out": 2,
    "cached": 0.16,
    "note": "≤32K 且输出<0.2K",
    "src": "official"
  },
  "glm-4.6v": {
    "in": 1,
    "out": 3,
    "cached": 0.2,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "≤32K；32-128K 为 2/6/0.4",
    "src": "official"
  },
  "glm-4.5v": {
    "in": 2,
    "out": 6,
    "cached": 0.4,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "≤32K；32-64K 为 4/12/0.8",
    "src": "official"
  },
  "kimi-k3": {
    "in": 20,
    "out": 100,
    "cached": 2,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "缓存命中率>90% 时实际成本低得多",
    "src": "derived"
  },
  "kimi-k2.7-code": {
    "in": 20,
    "out": 100,
    "cached": 2,
    "note": "编程版，按 K3 档近似",
    "src": "derived"
  },
  "kimi-k2.6": {
    "in": 8,
    "out": 32,
    "cached": 1,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "旧代，按美元价折算",
    "src": "derived"
  },
  "minimax-m3": {
    "in": 2.1,
    "out": 8.4,
    "cached": 0.42,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "≤512K 五折价；>512K 为 4.2/16.8/0.84",
    "src": "official"
  },
  "minimax-m2.7": {
    "in": 2.1,
    "out": 8.4,
    "cached": 0.42,
    "note": "缓存写入 2.625",
    "src": "official"
  },
  "minimax-m2.7-highspeed": {
    "in": 4.2,
    "out": 16.8,
    "cached": 0.42,
    "note": "高速版，缓存写入 2.625",
    "src": "official"
  },
  "minimax-m2.5": {
    "in": 2.1,
    "out": 8.4,
    "cached": 0.21,
    "note": "缓存写入 2.625",
    "src": "official"
  },
  "minimax-m2.5-highspeed": {
    "in": 4.2,
    "out": 16.8,
    "cached": 0.21,
    "note": "高速版",
    "src": "official"
  },
  "minimax-m2.1": {
    "in": 2.1,
    "out": 8.4,
    "cached": 0.21,
    "note": "缓存写入 2.625",
    "src": "official"
  },
  "minimax-m2": {
    "in": 2.1,
    "out": 8.4,
    "cached": 0.21,
    "note": "缓存写入 2.625",
    "src": "official"
  },
  "qwen3.8-max": {
    "in": 14.4,
    "out": 43.2,
    "cached": 3.6,
    "image": {
      "mode": "pixel",
      "divisor": 1024,
      "base": 2,
      "maxPixels": 16000000,
      "note": "h×w/1024+2，上限 1600 万像素/图"
    },
    "note": "1M 上下文；旗舰档",
    "src": "derived"
  },
  "qwen3.8-flash": {
    "in": 0.94,
    "out": 3.1,
    "cached": 0.115,
    "image": {
      "mode": "pixel",
      "divisor": 1024,
      "base": 2,
      "maxPixels": 16000000,
      "note": "h×w/1024+2，上限 1600 万像素/图"
    },
    "note": "1M 上下文；轻量主力（$0.13/$0.43）",
    "src": "derived"
  },
  "qwen3.7-max": {
    "in": 9,
    "out": 27,
    "cached": null,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "按 $1.25/$3.75 折算",
    "src": "derived"
  },
  "qwen3.7-plus": {
    "in": 2.3,
    "out": 9,
    "cached": 0.23,
    "image": {
      "mode": "pixel",
      "divisor": 1024,
      "base": 2,
      "maxPixels": 16000000,
      "note": "h×w/1024+2，上限 1600 万像素/图"
    },
    "note": "1M 上下文；均衡主力（$0.32/$1.25）",
    "src": "derived"
  },
  "qwen3.7-flash": {
    "in": 0.29,
    "out": 1.15,
    "cached": null,
    "image": {
      "mode": "pixel",
      "divisor": 1024,
      "base": 2,
      "maxPixels": 16000000,
      "note": "h×w/1024+2，上限 1600 万像素/图"
    },
    "note": "1M 上下文（$0.04/$0.16）",
    "src": "derived"
  },
  "qwen3.6-flash": {
    "in": 1.37,
    "out": 8.14,
    "cached": 0.137,
    "image": {
      "mode": "pixel",
      "divisor": 1024,
      "base": 2,
      "maxPixels": 16000000,
      "note": "h×w/1024+2，上限 1600 万像素/图"
    },
    "note": "按 $0.19/$1.13 折算",
    "src": "derived"
  },
  "qwen3.5-plus": {
    "in": 2.88,
    "out": 12.96,
    "cached": null,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "旧代",
    "src": "derived"
  },
  "qwen3.5-397b-a17b": {
    "in": 4.32,
    "out": 25.92,
    "cached": null,
    "note": "开源大尺寸",
    "src": "derived"
  },
  "qwen-plus": {
    "in": 5.76,
    "out": 14.4,
    "cached": null,
    "note": "旧代",
    "src": "derived"
  },
  "qwen-max": {
    "in": 14.4,
    "out": 43.2,
    "cached": null,
    "note": "映射到 3.8-Max 档",
    "src": "derived"
  },
  "qwen-flash": {
    "in": 0.29,
    "out": 1.15,
    "cached": null,
    "note": "映射到 3.7-Flash 档",
    "src": "derived"
  },
  "qwen-long": {
    "in": 3.6,
    "out": 14.4,
    "cached": null,
    "note": "10M 上下文",
    "src": "derived"
  },
  "gpt-5.6-sol": {
    "in": 28.8,
    "out": 144,
    "cached": 2.88,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "促销价；长上下文 57.6/216",
    "src": "derived"
  },
  "gpt-5.6-terra": {
    "in": 14.4,
    "out": 86.4,
    "cached": 1.44,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "促销价；长上下文 28.8/129.6",
    "src": "derived"
  },
  "gpt-5.6-luna": {
    "in": 1.44,
    "out": 8.64,
    "cached": 0.14,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "促销价；长上下文 2.88/12.96",
    "src": "derived"
  },
  "gpt-5.5": {
    "in": 36,
    "out": 216,
    "cached": 3.6,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "旧代旗舰",
    "src": "derived"
  },
  "gpt-5.5-pro": {
    "in": 216,
    "out": 1296,
    "cached": null,
    "note": "Pro 档",
    "src": "derived"
  },
  "gpt-5.4": {
    "in": 18,
    "out": 108,
    "cached": 1.8,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "旧代",
    "src": "derived"
  },
  "gpt-5.4-mini": {
    "in": 5.4,
    "out": 32.4,
    "cached": 0.54,
    "note": "旧代",
    "src": "derived"
  },
  "gpt-5.4-nano": {
    "in": 1.44,
    "out": 9,
    "cached": 0.14,
    "note": "旧代",
    "src": "derived"
  },
  "gpt-5.2": {
    "in": 12.6,
    "out": 100.8,
    "cached": null,
    "note": "旧代",
    "src": "derived"
  },
  "gpt-5.1": {
    "in": 9,
    "out": 72,
    "cached": null,
    "note": "旧代",
    "src": "derived"
  },
  "gpt-4.1": {
    "in": 14.4,
    "out": 57.6,
    "cached": 2.88,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "旧代",
    "src": "derived"
  },
  "gpt-4.1-mini": {
    "in": 2.88,
    "out": 11.52,
    "cached": 0.58,
    "note": "旧代",
    "src": "derived"
  },
  "gpt-4o": {
    "in": 18,
    "out": 72,
    "cached": null,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "旧代",
    "src": "derived"
  },
  "gpt-4o-mini": {
    "in": 1.08,
    "out": 4.32,
    "cached": null,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "旧代",
    "src": "derived"
  },
  "claude-fable-5": {
    "in": 72,
    "out": 360,
    "cached": 7.2,
    "note": "旧版缓存贵 4 倍",
    "src": "derived"
  },
  "claude-opus-5": {
    "in": 36,
    "out": 180,
    "cached": 3.6,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "1M 上下文，无长上下文档附加费",
    "src": "derived"
  },
  "claude-sonnet-5": {
    "in": 14.4,
    "out": 72,
    "cached": 1.44,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "促销价已转正",
    "src": "derived"
  },
  "gemini-3.8-flash": {
    "in": 5.4,
    "out": 27,
    "cached": 0.54,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "促销价至 2026-12-31",
    "src": "derived"
  },
  "gemini-3.7-flash": {
    "in": 5.4,
    "out": 27,
    "cached": 0.54,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "促销价至 2026-12-31",
    "src": "derived"
  },
  "gemini-3.6-flash": {
    "in": 5.4,
    "out": 27,
    "cached": 0.54,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "促销价至 2026-12-31",
    "src": "derived"
  },
  "gemini-3.5-flash": {
    "in": 10.8,
    "out": 64.8,
    "cached": 1.08,
    "note": "原价档",
    "src": "derived"
  },
  "gemini-3.5-flash-lite": {
    "in": 2.16,
    "out": 18,
    "cached": 0.22,
    "note": "轻量档",
    "src": "derived"
  },
  "gemini-3.1-flash-lite": {
    "in": 1.8,
    "out": 10.8,
    "cached": 0.18,
    "note": "预览",
    "src": "derived"
  },
  "gemini-2.5-pro": {
    "in": 9,
    "out": 72,
    "cached": 0.9,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "旧代",
    "src": "derived"
  },
  "gemini-2.5-flash": {
    "in": 2.16,
    "out": 18,
    "cached": 0.22,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "旧代",
    "src": "derived"
  },
  "gemini-2.5-flash-lite": {
    "in": 0.72,
    "out": 2.88,
    "cached": 0.07,
    "note": "旧代",
    "src": "derived"
  },
  "grok-4.6": {
    "in": 14.4,
    "out": 43.2,
    "cached": 3.6,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "≥200K 输入翻倍",
    "src": "derived"
  },
  "grok-4.5": {
    "in": 21.6,
    "out": 64.8,
    "cached": null,
    "image": {
      "mode": "unknown",
      "note": "支持图片输入，换算规则待补"
    },
    "note": "旧代",
    "src": "derived"
  }
});
