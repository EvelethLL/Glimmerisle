import fs from 'node:fs/promises';
import { createBackgroundBridge, reply } from './bridge.js';

export const inject = ['llm', 'connection'];

const jsonResponse = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
});

export function describeProject(project, providerId, route, address) {
  if (!project) return { providerId, name: null, baseUrl: null, memorySelected: null, memoryModel: null, routeError: 'project_config_unavailable' };
  const provider = project.providers?.find(item => item.id === providerId);
  const baseUrl = provider?.baseUrl ?? provider?.baseURL ?? null;
  const normalize = value => typeof value === 'string' ? value.replace(/\/+$/, '') : '';
  const endpointMatches = normalize(baseUrl) === normalize(address)
    && (!provider?.baseURL || !provider?.baseUrl || normalize(provider.baseURL) === normalize(provider.baseUrl));
  const memory = project.memory;
  const selected = memory?.useChatModel === false && memory?.provider === providerId;
  let routeError = null;
  if (!provider) routeError = 'project_provider_missing';
  else if (!endpointMatches) routeError = 'project_endpoint_mismatch';
  else if (selected && ![route.model, 'dsh-background'].includes(memory?.model)) routeError = 'project_model_mismatch';
  return { providerId, name: provider?.displayName || provider?.name || null, baseUrl, memorySelected: selected && !routeError, memoryModel: memory?.model || null, routeError };
}

/** Keep all HTTP servers and DSH routes owned by the plugin lifetime. */
export function apply(ctx, config) {
  if (!config?.projectConfigPath || !config?.routePath || !config?.projectProviderId) throw new Error('Project configuration, route path, and bridge provider ID are required.');
  ctx.effect(async () => {
    const saved = JSON.parse(await fs.readFile(config.routePath, 'utf8'));
    const raw = saved?.route;
    if (typeof raw?.provider !== 'string' || !raw.provider || typeof raw?.model !== 'string' || !raw.model) throw new Error('The saved background model binding is invalid.');
    const route = { provider: raw.provider, model: raw.model, ...(typeof raw.reasoningEffort === 'string' && raw.reasoningEffort ? { reasoningEffort: raw.reasoningEffort } : {}) };
    await ctx.llm.resolveModelInfo(route.provider, route.model);
    const readProject = async () => JSON.parse(await fs.readFile(config.projectConfigPath, 'utf8'));
    const getProvider = project => project.providers?.find(item => item.id === config.projectProviderId);
    const tokenFrom = project => project.dshProviderKeys?.[config.projectProviderId] || getProvider(project)?.apiKey || '';
    const bridge = createBackgroundBridge({ route, llm: ctx.llm, port: config.port ?? 18791, timeoutMs: config.timeoutMs ?? 165000, maxConcurrent: config.maxConcurrent ?? 2, async readToken() { return tokenFrom(await readProject()); } });
    await bridge.start();
    const disposers = [];
    try {
      const status = async () => {
        let project = null, projectError = null;
        try { project = await readProject(); } catch { projectError = 'project_config_unavailable'; }
        const token = project && tokenFrom(project);
        const snapshot = bridge.status();
        const projectStatus = describeProject(project, config.projectProviderId, route, snapshot.address);
        return { ...snapshot, configured: typeof token === 'string' && token.length >= 24 && !projectStatus.routeError, tokenConfigured: typeof token === 'string' && token.length >= 24, projectError, project: projectStatus };
      };
      const register = (path, method, action) => {
        if (typeof ctx.connection?.fetch?.register === 'function') {
          return ctx.connection.fetch.register({
            path,
            methods: [method],
            requestBody: 'buffered',
            async fetch(request) {
              if (method === 'POST' && request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
                return jsonResponse(415, { ok: false, errorCode: 'json_required' });
              }
              try { return await action(request); }
              catch { return jsonResponse(500, { ok: false, errorCode: 'bridge_status_unavailable' }); }
            },
          });
        }
        return ctx.webServer.register({ kind: 'exact', path, async handler(req, res) {
          const rejection = ctx.connection.requestRejection(req);
          if (rejection) return reply(res, rejection, { ok: false, errorCode: 'unauthorized' });
          if (req.method !== method) { res.setHeader('Allow', method); return reply(res, 405, { ok: false, errorCode: 'method_not_allowed' }); }
          if (method === 'POST' && req.headers['content-type']?.split(';')[0].trim() !== 'application/json') return reply(res, 415, { ok: false, errorCode: 'json_required' });
          req.resume();
          const controller = new AbortController();
          const disconnect = () => { if (!res.writableEnded) controller.abort(); };
          res.on('close', disconnect);
          try {
            const response = await action({ signal: controller.signal });
            reply(res, response.status, await response.json());
          } catch { reply(res, 500, { ok: false, errorCode: 'bridge_status_unavailable' }); }
          finally { res.off('close', disconnect); }
        } });
      };
      disposers.push(register('/api/glimmerisle-background-bridge/status', 'GET', async () => jsonResponse(200, await status())));
      disposers.push(register('/api/glimmerisle-background-bridge/test', 'POST', async (request) => {
        const result = await bridge.selfTest(request.signal);
        return jsonResponse(result.ok ? 200 : 502, result);
      }));
    } catch (error) {
      for (const dispose of disposers.reverse()) dispose();
      await bridge.close(); throw error;
    }
    return async () => { for (const dispose of disposers.reverse()) dispose(); await bridge.close(); };
  });
}
