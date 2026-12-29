import { buildUserPrompt } from '../../src/kernel/prompt.js';
import { getBridgeState } from './registry.mjs';
import { createTelegramClient, redactToken } from './telegram-client.mjs';
import { resolveCanonicalMemoryTarget, buildCrossPlatformRecencySection, normalizeOwnerLinks, findLinkByTg } from './identity-bridge.mjs';

const isTgChatKey = (chatKey) => /^tg:/i.test(String(chatKey ?? ''));
const BRIDGE_RESOLVER_KEY = Symbol.for('glimmerisle.telegramBridge.resolveMemoryTarget');

function createDualTransportFacade({ onebot, tgClient }) {
  const ob = onebot ?? null;
  const obActions = ob?.actions ?? {};

  const routeTgMedia = (tgAction, obAction) => (file, ...args) => (
    String(file ?? '').startsWith('tgfile:') ? tgAction(file, ...args) : obAction?.(file, ...args)
  );

  const actions = {
    getAccountIdentity: (...args) => obActions.getAccountIdentity?.(...args) ?? null,
    poke: (chatKey, ...args) => {
      if (isTgChatKey(chatKey)) throw new Error('Telegram 不支持拍一拍');
      return obActions.poke?.(chatKey, ...args);
    },
    recall: (messageId, chatKey, ...args) => {
      if (isTgChatKey(chatKey)) return tgClient.actions.recall(messageId, chatKey);
      return obActions.recall?.(messageId, chatKey, ...args);
    },
    getChatInfo: (chatKey, ...args) => (isTgChatKey(chatKey) ? tgClient.actions.getChatInfo(chatKey, ...args) : obActions.getChatInfo?.(chatKey, ...args)),
    getMembers: (...args) => obActions.getMembers?.(...args),
    getGroupMemberInfo: (...args) => obActions.getGroupMemberInfo?.(...args),
    getForward: (...args) => obActions.getForward?.(...args),
    getVideo: routeTgMedia((...a) => tgClient.actions.getVideo(...a), (...a) => obActions.getVideo?.(...a)),
    getFile: routeTgMedia((...a) => tgClient.actions.getFile(...a), (...a) => obActions.getFile?.(...a)),
    getRecord: routeTgMedia((...a) => tgClient.actions.getRecord(...a), (...a) => obActions.getRecord?.(...a)),
    getImage: routeTgMedia((...a) => tgClient.actions.getImage(...a), (...a) => obActions.getImage?.(...a)),
    listGroups: (...args) => obActions.listGroups?.(...args) ?? [],
    listFriends: (...args) => obActions.listFriends?.(...args) ?? [],
    getGroupMembers: (...args) => obActions.getGroupMembers?.(...args) ?? [],
    getGroupName: (chatKey, ...args) => (isTgChatKey(chatKey) ? tgClient.actions.getGroupName(chatKey, ...args) : obActions.getGroupName?.(chatKey, ...args)),
    getSelfMemberInfo: (chatKey, ...args) => (isTgChatKey(chatKey) ? tgClient.actions.getSelfMemberInfo(chatKey, ...args) : obActions.getSelfMemberInfo?.(chatKey, ...args)),
    addCustomFace: (...args) => obActions.addCustomFace?.(...args),
    modifyCustomFace: (...args) => obActions.modifyCustomFace?.(...args),
    deleteCustomFace: (...args) => obActions.deleteCustomFace?.(...args),
    fetchCustomFaces: (...args) => obActions.fetchCustomFaces?.(...args),
    fetchCustomFaceDetails: (...args) => obActions.fetchCustomFaceDetails?.(...args),
    getModerationMember: (...args) => obActions.getModerationMember?.(...args),
    getModerationMembers: (...args) => obActions.getModerationMembers?.(...args),
    moderateGroup: (...args) => obActions.moderateGroup?.(...args),
    sendTyping: (chatKey, ...args) => (isTgChatKey(chatKey) ? tgClient.actions.sendTyping(chatKey, ...args) : false),
  };

  return {
    get id() { return ob?.id ?? 'telegram'; },
    get selfId() { return ob?.selfId ?? (tgClient.botId || null); },
    get selfNickname() { return ob?.selfNickname ?? tgClient.botUsername ?? ''; },
    get segmentSupport() { return ob?.segmentSupport ?? { text: true, image: true, reply: true }; },
    get everConnected() { return Boolean(ob?.everConnected || tgClient.connected); },
    get connected() { return Boolean(ob?.connected || tgClient.connected); },
    status() {
      const obStatus = ob?.status?.() ?? { id: 'telegram', connected: false, selfId: null, error: null };
      const tgStatus = tgClient.status();
      return {
        ...obStatus,
        connected: Boolean(obStatus.connected || tgStatus.connected),
        telegram: tgStatus,
      };
    },
    send(chatKey, segments, opts = {}) {
      if (isTgChatKey(chatKey)) return tgClient.send(chatKey, segments, opts);
      if (typeof ob?.send !== 'function') throw Object.assign(new Error('QQ OneBot 传输未就绪'), { code: 'CAPABILITY_MISSING', status: 503, expose: true });
      return ob.send(chatKey, segments, opts);
    },
    toPlatformSegments(segments) {
      if (typeof ob?.toPlatformSegments === 'function') return ob.toPlatformSegments(segments);
      return segments;
    },
    reconnect() {
      ob?.reconnect?.();
      void tgClient.refreshConfig();
    },
    actions,
  };
}

export function wrapChatStore(previousFactory) {
  return (options = {}) => {
    const store = previousFactory(options);
    const state = getBridgeState(options?.lifecycle);
    if (state) {
      state.store = store;
      if (options?.dataDir && !state.dataDir) state.dataDir = options.dataDir;
    }
    return store;
  };
}

export function wrapMemoryStore(previousFactory) {
  return (options = {}) => {
    const memory = previousFactory(options);
    const state = getBridgeState(options?.lifecycle);
    if (!state) return memory;
    state.memory = memory;
    const readCfg = () => state.config?.get?.() ?? options?.cfg?.() ?? {};
    const resolverFn = (chatKey, opts = {}) => resolveCanonicalMemoryTarget(readCfg(), chatKey, opts);
    globalThis[BRIDGE_RESOLVER_KEY] = resolverFn;
    options?.lifecycle?.onDispose?.(() => {
      if (globalThis[BRIDGE_RESOLVER_KEY] === resolverFn) delete globalThis[BRIDGE_RESOLVER_KEY];
    });

    const wrapChatMethod = (name) => (chatKey, ...rest) => {
      const target = resolveCanonicalMemoryTarget(readCfg(), chatKey);
      return memory[name](target.chatKey, ...rest);
    };

    const wrapped = {
      ...memory,
      append(chatKey, payload = {}) {
        const target = resolveCanonicalMemoryTarget(readCfg(), chatKey, { userId: payload.userId });
        return memory.append(target.chatKey, { ...payload, userId: target.userId ?? payload.userId });
      },
      remove(chatKey, payload = {}) {
        const target = resolveCanonicalMemoryTarget(readCfg(), chatKey, { userId: payload.userId });
        return memory.remove(target.chatKey, { ...payload, userId: target.userId ?? payload.userId });
      },
      query(chatKey, opts = {}) {
        const target = resolveCanonicalMemoryTarget(readCfg(), chatKey, { userId: opts.userId });
        return memory.query(target.chatKey, { ...opts, ...(opts.userId !== undefined ? { userId: target.userId } : {}) });
      },
      formatForPrompt(chatKey, opts = {}) {
        const target = resolveCanonicalMemoryTarget(readCfg(), chatKey, {
          userIds: opts.userIds,
          preferredUserIds: opts.preferredUserIds,
        });
        return memory.formatForPrompt(target.chatKey, {
          ...opts,
          ...(opts.userIds !== undefined ? { userIds: target.userIds } : {}),
          ...(opts.preferredUserIds !== undefined ? { preferredUserIds: target.preferredUserIds } : {}),
        });
      },
      stats: wrapChatMethod('stats'),
      markConsolidated: wrapChatMethod('markConsolidated'),
      lastConsolidatedAt: wrapChatMethod('lastConsolidatedAt'),
      clearChat: wrapChatMethod('clearChat'),
      replaceMember(chatKey, payload = {}) {
        const target = resolveCanonicalMemoryTarget(readCfg(), chatKey, { userId: payload.userId });
        return memory.replaceMember(target.chatKey, { ...payload, userId: target.userId ?? payload.userId });
      },
      removeMember(chatKey, userId) {
        const target = resolveCanonicalMemoryTarget(readCfg(), chatKey, { userId });
        return memory.removeMember(target.chatKey, target.userId ?? userId);
      },
    };
    state.memory = wrapped;
    return wrapped;
  };
}

export function wrapServiceHost(previousFactory) {
  return (options = {}) => {
    const state = getBridgeState(options?.lifecycle);
    if (state) {
      state.config = options.config ?? state.config;
      state.bus = options.bus ?? state.bus;
      state.log = options.log ?? state.log;
    }

    const tgClient = state
      ? (state.tgClient ??= createTelegramClient({
          cfg: () => state.config?.get?.() ?? {},
          dataDir: state.dataDir,
          log: state.log,
          onEvent: async (evt) => {
            if (typeof state.onProviderEvent === 'function') {
              return state.onProviderEvent(evt);
            }
          },
        }))
      : null;

    const origContextFor = options.contextFor;
    const wrappedOptions = {
      ...options,
      contextFor(name, context) {
        const next = typeof origContextFor === 'function' ? origContextFor(name, context) : context;
        if (name === 'transport.provider' && state && typeof next?.onEvent === 'function') {
          state.onProviderEvent = next.onEvent;
        }
        return next;
      },
    };

    const host = previousFactory(wrappedOptions);
    if (!state || !tgClient) return host;

    state.offConfig = options.config?.onChange?.(() => {
      if (!state.disposed) void tgClient.refreshConfig().catch(() => {});
    }) ?? null;

    let cachedBase = Symbol('init');
    let cachedFacade = null;

    return {
      ...host,
      async start() {
        await host.start();
        await tgClient.start();
      },
      async stop() {
        await tgClient.stop();
        await host.stop();
      },
      get(name) {
        const base = host.get(name);
        if (name !== 'transport.provider') return base;
        if (!base && tgClient.status().enabled !== true) return undefined;
        if (base !== cachedBase || !cachedFacade) {
          cachedBase = base;
          cachedFacade = createDualTransportFacade({ onebot: base, tgClient });
        }
        return cachedFacade;
      },
    };
  };
}

export function wrapSystemPrompt(previousFn) {
  return (params = {}) => {
    const chatKey = String(params?.chatKey ?? '');
    if (!isTgChatKey(chatKey) || !Array.isArray(params?.extraSections) || params.extraSections.length === 0) {
      return previousFn(params);
    }
    const links = normalizeOwnerLinks(params?.cfg ?? {});
    if (links.length === 0) return previousFn(params);

    const isOwnerTgPrivate = /^tg:private:(\d+)$/i.exec(chatKey);
    const activeLink = isOwnerTgPrivate ? findLinkByTg(params.cfg, isOwnerTgPrivate[1]) : null;
    const patchedSections = params.extraSections.map((sec) => {
      if (!sec || typeof sec.content !== 'string' || !['soulmate-owner', 'soulmate-cert'].includes(sec.id)) {
        return sec;
      }
      let content = sec.content;
      for (const { qqId, tgId } of links) {
        content = content.split(`(TG:${qqId})`).join(`(TG:${tgId})`);
        content = content.split(`(QQ:${qqId})`).join(`(TG:${tgId})`);
      }
      if (activeLink && sec.id === 'soulmate-owner') {
        content = content.replace(
          '- 现在不是主人在跟你说话，用对普通群友的通用设定。认出主人（行首号码命中）时保持偏爱与亲近，但不要把只对主人才用的称呼或亲昵用在别人身上。',
          '- 现在主人在跟你说话，按角色设定里对主人的相处方式回应。同批有其他人在场时收着点：别把只对主人的称呼和亲昵甩到别人身上。',
        );
      }
      return content === sec.content ? sec : { ...sec, content };
    });

    return previousFn({ ...params, extraSections: patchedSections });
  };
}

export function wrapUserPrompt(previousFn) {
  const wrapped = (params = {}) => {
    const baseText = previousFn(params);
    const state = getBridgeState(params?.lifecycle);
    if (!state || !params?.chatKey || !state.store || !state.config) return baseText;

    const cfg = state.config.get?.() ?? {};
    const snippet = buildCrossPlatformRecencySection({
      cfg,
      store: state.store,
      chatKey: params.chatKey,
      now: params.now instanceof Date ? params.now.getTime() : Date.now(),
    });
    if (!snippet) return baseText;

    const marker = '\n\n【当前时间】';
    const idx = baseText.lastIndexOf(marker);
    if (idx >= 0) {
      return `${baseText.slice(0, idx)}\n\n${snippet}${baseText.slice(idx)}`;
    }
    return `${baseText}\n\n${snippet}`;
  };
  if (previousFn === buildUserPrompt || previousFn?.preservesCacheStableTranscript === true) {
    wrapped.preservesCacheStableTranscript = true;
  }
  return wrapped;
}

export function wrapAgentRunner(previousFn) {
  return async (params = {}) => {
    const chatKey = String(params?.execContext?.chatKey ?? params?.session?.chatKey ?? '');
    const state = getBridgeState(params?.lifecycle);
    const tgClient = state?.tgClient ?? null;
    const cfg = typeof params?.cfgFor === 'function' ? params.cfgFor() : (params?.cfg ?? {});

    let timer = null;
    const shouldType = Boolean(
      tgClient
      && isTgChatKey(chatKey)
      && cfg?.telegram?.enabled === true
      && cfg?.telegram?.typingIndicator !== false
    );

    if (shouldType) {
      const fireTyping = () => {
        if (params?.signal?.aborted) return;
        void tgClient.actions.sendTyping(chatKey, { signal: params.signal }).catch(() => {});
      };
      fireTyping();
      timer = setInterval(fireTyping, 4500);
      timer.unref?.();
    }

    try {
      return await previousFn(params);
    } finally {
      if (timer !== null) clearInterval(timer);
    }
  };
}

export function wrapConsoleRoutes(previousRegister) {
  return (http, deps = {}) => {
    const state = getBridgeState(deps?.lifecycle);
    if (state) {
      if (deps.dataDir && !state.dataDir) state.dataDir = deps.dataDir;
      if (deps.config && !state.config) state.config = deps.config;
      if (deps.store && !state.store) state.store = deps.store;
      if (deps.log) state.log = deps.log;
    }

    const wrapRouteRegistrar = (origRoute) => (method, routePath, handler) => {
      const m = String(method || '').toUpperCase();
      if (m === 'GET' && routePath === '/api/status') {
        return origRoute(method, routePath, async (ctx) => {
          const res = await handler(ctx);
          const tg = state?.tgClient?.status?.() ?? {
            enabled: deps.config?.get?.()?.telegram?.enabled === true,
            connected: false,
            botId: null,
            botUsername: '',
            error: null,
          };
          return {
            ...res,
            telegram: {
              enabled: Boolean(tg.enabled),
              hasToken: Boolean(tg.hasToken),
              connected: Boolean(tg.connected),
              botId: tg.botId ?? null,
              botUsername: tg.botUsername ?? '',
              botFirstName: tg.botFirstName ?? '',
              error: tg.error ?? null,
            },
          };
        });
      }
      return origRoute(method, routePath, handler);
    };

    const wrapScope = (scope) => {
      if (!scope || typeof scope !== 'object') return scope;
      const origRoute = typeof scope.route === 'function' ? scope.route.bind(scope) : null;
      if (!origRoute) return scope;
      return Object.create(scope, {
        route: { value: wrapRouteRegistrar(origRoute), enumerable: true },
      });
    };

    const descriptors = {};
    if (typeof http?.route === 'function') {
      descriptors.route = { value: wrapRouteRegistrar(http.route.bind(http)), enumerable: true };
    }
    if (typeof http?.createRouteScope === 'function') {
      descriptors.createRouteScope = {
        value: (...scopeArgs) => wrapScope(http.createRouteScope(...scopeArgs)),
        enumerable: true,
      };
    }
    const wrappedHttp = Object.create(http, descriptors);

    if (typeof http?.route === 'function') {
      http.route('GET', '/api/telegram/status', () => {
        const cfgTg = deps.config?.get?.()?.telegram ?? {};
        const status = state?.tgClient?.status?.() ?? {
          enabled: cfgTg.enabled === true,
          hasToken: Boolean(String(cfgTg.token ?? '').trim()),
          running: false,
          connected: false,
          botId: null,
          botUsername: '',
          botFirstName: '',
          error: null,
          knownChatsCount: 0,
          ownerLinksCount: Array.isArray(cfgTg.ownerLinks) ? cfgTg.ownerLinks.length : 0,
        };
        return { ok: true, ...status };
      });

      http.route('POST', '/api/telegram/test', async ({ body }) => {
        const cfgTg = deps.config?.get?.()?.telegram ?? {};
        const token = String(body?.token ?? cfgTg.token ?? '').trim();
        const apiBaseUrl = String(body?.apiBaseUrl ?? cfgTg.apiBaseUrl ?? '').trim();
        const proxyUrl = body?.proxyUrl !== undefined ? String(body.proxyUrl) : String(cfgTg.proxyUrl ?? '');
        if (!token) {
          return { ok: false, error: '请先填写 Telegram Bot Token' };
        }
        try {
          const client = state?.tgClient ?? createTelegramClient({ cfg: () => deps.config?.get?.() ?? {}, log: deps.log });
          return await client.testConnection({ token, apiBaseUrl, proxyUrl });
        } catch (err) {
          return { ok: false, error: redactToken(err?.message || err, token) };
        }
      });

      http.route('GET', '/api/telegram/avatar', async ({ query }) => {
        const cfgTg = deps.config?.get?.()?.telegram ?? {};
        const userId = String(query?.userId ?? '').trim();
        const refresh = query?.refresh === '1' || query?.refresh === 'true';
        if (!userId || cfgTg.enabled !== true || !String(cfgTg.token ?? '').trim()) {
          return { ok: true, found: false, dataUrl: '' };
        }
        const client = state?.tgClient ?? null;
        if (!client?.actions?.getAvatar) {
          return { ok: true, found: false, dataUrl: '' };
        }
        try {
          return await client.actions.getAvatar(userId, { refresh });
        } catch {
          return { ok: true, found: false, dataUrl: '' };
        }
      });
    }

    return previousRegister(wrappedHttp, deps);
  };
}
