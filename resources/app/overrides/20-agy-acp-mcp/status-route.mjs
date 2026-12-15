import { getController, getPrimaryController } from './registry.mjs';

export function registerStatusRoute(http, deps = {}) {
  const resolveController = () => getController(deps.dataDir) || getPrimaryController();

  const readStatus = () => {
    const controller = resolveController();
    if (!controller) {
      return {
        ok: true,
        lazy: true,
        running: false,
        reason: 'agy-acp-mcp 尚未启动或当前为非主实例',
      };
    }
    return {
      ok: true,
      ...controller.status(),
    };
  };

  http.route('GET', '/api/acp/status', readStatus);
  http.route('GET', '/api/agy-acp-mcp/status', readStatus);
  http.route('GET', '/api/agy-bridge/status', readStatus);

  http.route('POST', '/api/acp/detect', ({ body = {} }) => {
    const controller = resolveController();
    if (!controller || typeof controller.detectAcp !== 'function') {
      return {
        ok: false,
        binaryFound: false,
        binaryPath: '',
        args: [],
        error: '本地 ACP 服务控制器当前未就绪',
      };
    }
    let preset = body?.preset ?? '';
    let baseUrl = body?.baseUrl ?? '';
    let command = body?.command;
    let args = body?.args;

    if (body?.providerId) {
      const cfg = typeof deps?.config?.get === 'function' ? deps.config.get() : {};
      const provider = (cfg?.providers || []).find((p) => p?.id === body.providerId);
      if (provider) {
        baseUrl = baseUrl || provider.baseUrl || provider.baseURL || '';
        preset = preset || provider.acp?.preset || '';
        if (command === undefined) command = provider.acp?.command || '';
        if (args === undefined) args = provider.acp?.args;
      }
    }

    return controller.detectAcp({
      command: command ?? '',
      args,
      preset,
      baseUrl,
    });
  });
}
