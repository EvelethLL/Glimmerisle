window.__ModuleLoader__.load({
  id: '@local/glimmerisle-background-bridge',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'glimmerisle.backgroundBridge';
    const SECTION = 'glimmerisle-background-bridge';
    const STATUS_URL = '/api/glimmerisle-background-bridge/status';
    const TEST_URL = '/api/glimmerisle-background-bridge/test';
    const ADDRESS = 'http://127.0.0.1:18791/v1';
    const REFRESH_MS = 10000;
    const copy = {
      en: {
        title: 'Glimmerisle background bridge', nav: 'Glimmerisle bridge',
        description: 'View the DSH model route used for Glimmerisle background requests.',
        refresh: 'Refresh', refreshing: 'Refreshing…', test: 'Run self-test', testing: 'Testing…',
        testHint: 'Sends one tiny synthetic request to the bound model. It does not write Glimmerisle data or verify that the project can save results.',
        testSuccess: 'Self-test passed · {model} · {duration}', testFailure: 'Self-test failed: {reason}', testedAt: 'Tested {time}',
        loading: 'Loading bridge status…', unavailable: '—', defaultValue: 'Default',
        live: 'Listening', stopped: 'Stopped', unconfigured: 'Setup incomplete',
        counts: 'Current run', active: 'Active / limit', calls: 'Total requests', succeeded: 'Succeeded', failed: 'Failed',
        binding: 'Model and connection', provider: 'DSH provider', model: 'Bound model', reasoning: 'Reasoning effort',
        address: 'Local API address', token: 'Local credential', ready: 'Configured', missing: 'Missing',
        uptime: 'Uptime', startedAt: 'Started', project: 'Glimmerisle route', projectProvider: 'Project provider',
        memoryRoute: 'Memory route', memorySelected: 'Uses this bridge', memoryOther: 'Uses another route',
        memoryModel: 'Memory model', projectAddress: 'Project API address',
        projectReadError: 'Cannot read the Glimmerisle configuration.',
        projectRouteError: 'The project route does not match the bridge. Check its API address and model.',
        returnedHint: 'Succeeded means the bridge returned a result. Check Glimmerisle to confirm that the project saved it.',
        recent: 'Recent requests', empty: 'No requests in this DSH run yet.',
        metadataHint: 'Up to 20 recent requests. Only metadata is shown; message text and secrets are excluded.',
        countersHint: 'Counters and recent requests reset when the bridge restarts.',
        refreshHint: 'Refreshes every 10 seconds while this page is visible.', lastUpdated: 'Updated {time}',
        lastError: 'Latest model error', stale: 'Status could not be refreshed. The last successful snapshot is shown.',
        sourceProject: 'Project', sourceTest: 'Self-test', sourceOther: 'Other',
        statusRunning: 'Running', statusSucceeded: 'Succeeded', statusFailed: 'Failed', statusCancelled: 'Cancelled',
        statusUnknown: 'Unknown', requestId: 'Request ID', finishedAt: 'Finished', duration: 'Duration',
        source: 'Source', status: 'Status', errorCode: 'Error code', inputChars: 'Input characters', outputChars: 'Output characters',
        seconds: '{value} s', minutes: '{minutes} min {seconds} s',
        errorNetwork: 'Cannot connect to the DSH status service.', errorTimeout: 'The request timed out.',
        errorHttp: 'HTTP {status}', errorInvalid: 'The service returned an invalid response.',
        errorGeneric: 'Request failed.', errorDetail: '{reason} ({code})',
      },
      zh: {
        title: 'Glimmerisle 副轨', nav: 'Glimmerisle 副轨',
        description: '查看 Glimmerisle 后台请求使用的 DSH 模型通道。',
        refresh: '刷新', refreshing: '刷新中…', test: '运行自检', testing: '自检中…',
        testHint: '向绑定模型发送一条极短的虚构请求，不写入 Glimmerisle 数据，也不验证项目能否保存结果。',
        testSuccess: '自检通过 · {model} · {duration}', testFailure: '自检失败：{reason}', testedAt: '自检时间：{time}',
        loading: '正在读取副轨状态…', unavailable: '—', defaultValue: '默认',
        live: '正在监听', stopped: '已停止', unconfigured: '配置未完成',
        counts: '本次运行', active: '当前并发 / 上限', calls: '请求总数', succeeded: '成功', failed: '失败',
        binding: '模型与连接', provider: 'DSH 渠道', model: '绑定模型', reasoning: '思考强度',
        address: '本机 API 地址', token: '本机凭据', ready: '已配置', missing: '未配置',
        uptime: '运行时长', startedAt: '启动时间', project: 'Glimmerisle 路由', projectProvider: '项目渠道',
        memoryRoute: '记忆整理路由', memorySelected: '已使用此副轨', memoryOther: '使用其他路由',
        memoryModel: '记忆整理模型', projectAddress: '项目 API 地址',
        projectReadError: '无法读取 Glimmerisle 配置。',
        projectRouteError: '项目路由与副轨绑定不一致，请核对项目渠道的 API 地址和模型。',
        returnedHint: '「成功」表示副轨已返回结果；项目是否保存，请到 Glimmerisle 查看。',
        recent: '最近请求', empty: '本次 DSH 运行尚无请求。',
        metadataHint: '最多展示最近 20 条请求的元数据，不展示消息正文或密钥。',
        countersHint: '副轨重启后，计数和最近请求记录会重新开始。',
        refreshHint: '此页可见时每 10 秒刷新一次。', lastUpdated: '更新于 {time}',
        lastError: '最近模型错误', stale: '状态刷新失败，当前展示上次成功读取的状态。',
        sourceProject: '项目', sourceTest: '自检', sourceOther: '其他',
        statusRunning: '进行中', statusSucceeded: '成功', statusFailed: '失败', statusCancelled: '已取消',
        statusUnknown: '未知', requestId: '请求 ID', finishedAt: '完成时间', duration: '耗时',
        source: '来源', status: '状态', errorCode: '错误码', inputChars: '输入字符数', outputChars: '输出字符数',
        seconds: '{value} 秒', minutes: '{minutes} 分 {seconds} 秒',
        errorNetwork: '无法连接 DSH 状态服务。', errorTimeout: '请求超时。',
        errorHttp: 'HTTP {status}', errorInvalid: '服务返回的状态格式无效。',
        errorGeneric: '请求失败。', errorDetail: '{reason}（{code}）',
      },
    };
    // Settings chrome and control geometry follow the installed settings shell.
    // All UI colors are semantic host aliases; artwork has its own SVG palette.
    const styles = `
.gbb-page{display:flex;flex-direction:column;gap:24px;min-width:0;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:22px}
.gbb-page *{box-sizing:border-box}.gbb-page h2,.gbb-page h3,.gbb-page p{margin:0}
.gbb-page h2{font-size:20px;font-weight:500;line-height:28px}.gbb-page h3{font-size:14px;font-weight:500;line-height:22px}
.gbb-header,.gbb-section{display:flex;flex-direction:column;gap:12px}.gbb-header{gap:8px}.gbb-description,.gbb-note{font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.gbb-toolbar,.gbb-heading,.gbb-line{display:flex;flex-wrap:wrap;align-items:center;gap:8px}.gbb-heading{justify-content:space-between}.gbb-toolbar{margin-top:4px}
.gbb-button{display:inline-flex;align-items:center;justify-content:center;min-height:32px;padding:5px 12px;border:1px solid var(--dsw-alias-border-l3);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;cursor:pointer}
.gbb-button:disabled{color:var(--dsw-alias-label-tertiary);cursor:default}.gbb-button:focus-visible,.gbb-request summary:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
@media(hover:hover){.gbb-button:not(:disabled):hover,.gbb-request summary:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.gbb-badge{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}.gbb-dot{width:6px;height:6px;flex:none;border-radius:50%;background:var(--dsw-alias-label-tertiary)}
.gbb-badge[data-tone=success] .gbb-dot{background:var(--dsw-alias-state-success-primary)}.gbb-badge[data-tone=error] .gbb-dot{background:var(--dsw-alias-state-error-primary)}.gbb-badge[data-tone=running] .gbb-dot{background:var(--dsw-alias-state-business-primary)}
.gbb-stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.gbb-stat{padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;min-width:0}.gbb-stat-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}.gbb-stat-value{font-size:20px;line-height:28px;font-weight:500;font-variant-numeric:tabular-nums;margin-top:4px}
.gbb-values{margin:0;display:grid;grid-template-columns:124px minmax(0,1fr);gap:8px 12px;font-size:13px;line-height:20px}.gbb-values dt{color:var(--dsw-alias-label-secondary)}.gbb-values dd{min-width:0;margin:0;overflow-wrap:anywhere}.gbb-page code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;overflow-wrap:anywhere}
.gbb-feedback:empty{display:none}.gbb-notice{padding:10px 12px;border:1px solid var(--dsw-alias-border-l3);border-radius:8px;font-size:13px;line-height:20px;overflow-wrap:anywhere}.gbb-notice[data-tone=error]{color:var(--dsw-alias-state-error-primary)}.gbb-notice p+p{margin-top:4px}.gbb-error-code{margin-top:4px}
.gbb-requests{list-style:none;margin:0;padding:0;border-top:1px solid var(--dsw-alias-border-l2)}.gbb-requests>li{border-bottom:1px solid var(--dsw-alias-border-l2)}
.gbb-request summary{display:flex;align-items:center;gap:8px;padding:12px 4px;cursor:pointer;border-radius:4px;list-style:none}.gbb-request summary::-webkit-details-marker{display:none}.gbb-chevron{flex:none;color:var(--dsw-alias-label-tertiary)}.gbb-request[open] .gbb-chevron{transform:rotate(90deg)}.gbb-request-main{min-width:0;flex:1}.gbb-request-id{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary)}.gbb-request-duration{flex:none;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}.gbb-request .gbb-values{padding:0 4px 16px 24px}.gbb-time{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
@media(max-width:480px){.gbb-values{grid-template-columns:104px minmax(0,1fr);gap:8px}.gbb-request .gbb-values{padding-left:4px}.gbb-request summary{gap:6px}.gbb-stat{padding:10px}.gbb-page{gap:20px}}
`;
    function text(value, fallback = '—') {
      return typeof value === 'string' && value.trim() ? value.slice(0, 240) : fallback;
    }
    function count(value) {
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
    }
    function code(value) {
      return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,96}$/.test(value) ? value : null;
    }
    function timestamp(value) {
      if (typeof value !== 'string' && typeof value !== 'number') return NaN;
      return new Date(value).getTime();
    }
    function requestStatus(value) {
      return ({ running: ['statusRunning', 'running'], succeeded: ['statusSucceeded', 'success'], failed: ['statusFailed', 'error'], cancelled: ['statusCancelled', 'neutral'] })[value] || ['statusUnknown', 'neutral'];
    }
    function requestSource(value, t) {
      return t(value === 'project' ? 'sourceProject' : value === 'self-test' ? 'sourceTest' : 'sourceOther');
    }
    async function callApi(url, options, signal) {
      let response;
      try {
        response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...options, signal, headers: { Accept: 'application/json', ...(options.headers || {}) } });
      } catch (error) {
        if (signal.aborted) throw { kind: signal.reason === 'timeout' ? 'timeout' : 'aborted' };
        throw { kind: 'network' };
      }
      let body;
      try { body = await response.json(); } catch {
        if (signal.aborted) throw { kind: signal.reason === 'timeout' ? 'timeout' : 'aborted' };
        throw { kind: response.ok ? 'invalid' : 'http', status: response.status };
      }
      if (!response.ok) throw { kind: 'http', status: response.status, code: code(body?.errorCode || body?.error?.code) };
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw { kind: 'invalid' };
      return body;
    }
    function errorLabel(error, t) {
      const reason = error?.kind === 'http' ? t('errorHttp', { status: error.status })
        : t(({ network: 'errorNetwork', timeout: 'errorTimeout', invalid: 'errorInvalid' })[error?.kind] || 'errorGeneric');
      return code(error?.code) ? t('errorDetail', { reason, code: error.code }) : reason;
    }
    function Badge({ label, tone = 'neutral' }) {
      return h('span', { className: 'gbb-badge', 'data-tone': tone }, h('span', { className: 'gbb-dot', 'aria-hidden': true }), label);
    }
    function Values({ entries }) {
      return h('dl', { className: 'gbb-values' }, entries.map(([label, value], index) => h(React.Fragment, { key: index }, h('dt', null, label), h('dd', null, value))));
    }
    function NavIcon({ size = 16 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M3 17h18M5 20V10a7 7 0 0 1 14 0v10M9 7v10m6-10v10' }));
    }
    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, copy), 'glimmerisle bridge: locale');
        const t = ctx.locale.bind(NS);
        function StatusPanel(props) {
          const tr = props.t || t;
          const locale = ctx.locale.getSnapshot().active;
          const [data, setData] = React.useState(null);
          const [error, setError] = React.useState(null);
          const [refreshing, setRefreshing] = React.useState(false);
          const [updatedAt, setUpdatedAt] = React.useState(null);
          const [testing, setTesting] = React.useState(false);
          const [testResult, setTestResult] = React.useState(null);
          const alive = React.useRef(false);
          const statusRequest = React.useRef(null);
          const testRequest = React.useRef(null);
          const loadStatus = React.useCallback(async () => {
            if (!alive.current || document.visibilityState === 'hidden' || statusRequest.current) return;
            const controller = new AbortController();
            statusRequest.current = controller;
            const timeout = setTimeout(() => controller.abort('timeout'), 12000);
            setRefreshing(true);
            try {
              const body = await callApi(STATUS_URL, { method: 'GET' }, controller.signal);
              if (controller.signal.aborted || !alive.current) return;
              setData(body); setError(null); setUpdatedAt(Date.now());
            } catch (failure) {
              if (alive.current && failure?.kind !== 'aborted') setError(failure);
            } finally {
              clearTimeout(timeout);
              if (statusRequest.current === controller) {
                statusRequest.current = null;
                if (alive.current) setRefreshing(false);
              }
            }
          }, []);
          React.useEffect(() => {
            alive.current = true;
            let timer;
            function visibilityChanged() {
              clearInterval(timer);
              timer = undefined;
              if (document.visibilityState !== 'hidden') {
                void loadStatus();
                timer = setInterval(() => { void loadStatus(); }, REFRESH_MS);
              } else {
                statusRequest.current?.abort('hidden');
              }
            }
            visibilityChanged();
            document.addEventListener('visibilitychange', visibilityChanged);
            return () => {
              alive.current = false;
              clearInterval(timer);
              document.removeEventListener('visibilitychange', visibilityChanged);
              const pendingStatus = statusRequest.current;
              const pendingTest = testRequest.current;
              statusRequest.current = null;
              testRequest.current = null;
              pendingStatus?.abort('unmounted');
              pendingTest?.abort('unmounted');
            };
          }, [loadStatus]);
          const runTest = React.useCallback(async () => {
            if (!alive.current || testRequest.current) return;
            const controller = new AbortController();
            testRequest.current = controller;
            const timeout = setTimeout(() => controller.abort('timeout'), 180000);
            setTesting(true); setTestResult(null);
            try {
              const body = await callApi(TEST_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, controller.signal);
              if (controller.signal.aborted || !alive.current) return;
              setTestResult(body.ok === true
                ? { ok: true, model: text(body.model), durationMs: count(body.durationMs), testedAt: body.testedAt || Date.now() }
                : { ok: false, error: { code: code(body.errorCode) }, testedAt: body.testedAt || Date.now() });
            } catch (failure) {
              if (alive.current && failure?.kind !== 'aborted') setTestResult({ ok: false, error: failure, testedAt: Date.now() });
            } finally {
              clearTimeout(timeout);
              if (testRequest.current === controller) {
                testRequest.current = null;
                if (alive.current) { setTesting(false); void loadStatus(); }
              }
            }
          }, [loadStatus]);
          function number(value) { return count(value) === null ? tr('unavailable') : count(value).toLocaleString(locale); }
          function date(value) {
            const instant = timestamp(value);
            return Number.isFinite(instant) ? new Date(instant).toLocaleString(locale) : tr('unavailable');
          }
          function duration(value) {
            const ms = count(value);
            if (ms === null) return tr('unavailable');
            return ms >= 60000
              ? tr('minutes', { minutes: Math.floor(ms / 60000), seconds: Math.floor(ms / 1000) % 60 })
              : tr('seconds', { value: (ms / 1000).toLocaleString(locale, { maximumFractionDigits: 2 }) });
          }
          function mono(value) { return h('code', null, text(value, tr('unavailable'))); }
          const route = data?.route || {};
          const project = data?.project || {};
          const lastTest = data?.lastTest;
          const shownTest = testing ? null : testResult || (lastTest && typeof lastTest.ok === 'boolean' ? {
            ok: lastTest.ok, model: text(lastTest.model), durationMs: count(lastTest.durationMs),
            error: { code: code(lastTest.errorCode) }, testedAt: lastTest.testedAt,
          } : null);
          const requests = Array.isArray(data?.requests) ? data.requests.filter(item => item && typeof item === 'object')
            .slice().sort((a, b) => (timestamp(b.startedAt) || 0) - (timestamp(a.startedAt) || 0)).slice(0, 20) : [];
          const state = !data ? null : data.listening === false ? ['stopped', 'neutral']
            : data.configured === false || data.tokenConfigured === false ? ['unconfigured', 'error'] : ['live', 'success'];
          return h('section', { className: 'gbb-page', 'aria-label': tr('title') },
            h('style', null, styles),
            h('header', { className: 'gbb-header' },
              h('div', { className: 'gbb-heading' }, h('h2', null, tr('title')), state && h(Badge, { label: tr(state[0]), tone: state[1] })),
              h('p', { className: 'gbb-description' }, tr('description')),
              h('div', { className: 'gbb-toolbar' },
                h('button', { type: 'button', className: 'gbb-button', disabled: refreshing, onClick: () => { void loadStatus(); }, 'aria-busy': refreshing }, tr(refreshing ? 'refreshing' : 'refresh')),
                h('button', { type: 'button', className: 'gbb-button', disabled: testing || !data || data.listening === false || data.configured === false, onClick: () => { void runTest(); }, 'aria-busy': testing, 'aria-describedby': 'gbb-test-hint' }, tr(testing ? 'testing' : 'test'))),
              h('p', { id: 'gbb-test-hint', className: 'gbb-note' }, tr('testHint')),
              h('p', { className: 'gbb-note' }, updatedAt ? tr('lastUpdated', { time: date(updatedAt) }) + ' · ' + tr('refreshHint') : tr('refreshHint'))),
            !data && !error && h('p', { className: 'gbb-note', role: 'status' }, tr('loading')),
            error && h('div', { className: 'gbb-notice', 'data-tone': 'error', role: 'alert' },
              data && h('p', null, tr('stale')), h('p', null, errorLabel(error, tr))),
            h('div', { className: 'gbb-feedback', 'aria-live': 'polite', 'aria-atomic': true },
              testing && h('p', { className: 'gbb-note' }, tr('testing')),
              shownTest && h('div', { className: 'gbb-notice', 'data-tone': shownTest.ok ? 'success' : 'error' },
                h('p', null, shownTest.ok
                  ? tr('testSuccess', { model: shownTest.model, duration: duration(shownTest.durationMs) })
                  : tr('testFailure', { reason: errorLabel(shownTest.error, tr) })),
                h('p', { className: 'gbb-note' }, tr('testedAt', { time: date(shownTest.testedAt) })))),
            data && h(React.Fragment, null,
              h('section', { className: 'gbb-section' }, h('h3', null, tr('counts')),
                h('div', { className: 'gbb-stats' }, [
                  ['active', number(data.active) + ' / ' + number(data.maxConcurrent)], ['calls', number(data.calls)],
                  ['succeeded', number(data.completed)], ['failed', number(data.failed)],
                ].map(([key, value]) => h('div', { key, className: 'gbb-stat' }, h('div', { className: 'gbb-stat-label' }, tr(key)), h('div', { className: 'gbb-stat-value' }, value)))),
                h('p', { className: 'gbb-note' }, tr('countersHint')),
                h('p', { className: 'gbb-note' }, tr('returnedHint'))),
              h('section', { className: 'gbb-section' }, h('h3', null, tr('binding')),
                h(Values, { entries: [[tr('provider'), mono(route.provider)], [tr('model'), mono(route.model)], [tr('reasoning'), text(route.reasoningEffort, tr('defaultValue'))],
                  [tr('address'), mono(data.address || ADDRESS)], [tr('token'), tr(data.tokenConfigured ? 'ready' : 'missing')],
                  [tr('uptime'), duration(data.uptimeMs)], [tr('startedAt'), date(data.startedAt)]] }),
                code(data.lastError) && h('p', { className: 'gbb-notice', 'data-tone': 'error' }, tr('lastError') + ': ', mono(code(data.lastError)))),
              h('section', { className: 'gbb-section' }, h('h3', null, tr('project')),
                h(Values, { entries: [[tr('projectProvider'), text(project.name, text(project.providerId))],
                  [tr('projectAddress'), mono(project.baseUrl)],
                  [tr('memoryRoute'), data.projectError || project.memorySelected == null ? tr('unavailable') : tr(project.memorySelected ? 'memorySelected' : 'memoryOther')],
                  [tr('memoryModel'), mono(project.memoryModel)]] }),
                data.projectError && h('p', { className: 'gbb-notice', 'data-tone': 'error', role: 'status' },
                  tr('projectReadError'), code(data.projectError) ? ' (' + code(data.projectError) + ')' : ''),
                project.routeError && h('p', { className: 'gbb-notice', 'data-tone': 'error', role: 'status' },
                  tr('projectRouteError'), code(project.routeError) ? ' (' + code(project.routeError) + ')' : '')),
              h('section', { className: 'gbb-section' }, h('h3', null, tr('recent')),
                h('p', { className: 'gbb-note' }, tr('metadataHint')),
                !requests.length ? h('p', { className: 'gbb-note' }, tr('empty')) : h('ol', { className: 'gbb-requests' }, requests.map((request, index) => {
                  const status = requestStatus(request.status);
                  return h('li', { key: text(request.id, String(index)) }, h('details', { className: 'gbb-request' },
                    h('summary', null,
                      h('svg', { width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', className: 'gbb-chevron', 'aria-hidden': true }, h('path', { d: 'm6 3 5 5-5 5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' })),
                      h('span', { className: 'gbb-request-main' }, h('span', { className: 'gbb-line' },
                        h(Badge, { label: tr(status[0]), tone: status[1] }), h('span', { className: 'gbb-time' }, requestSource(request.source, tr)),
                        h('time', { className: 'gbb-time' }, date(request.startedAt))), h('code', { className: 'gbb-request-id' }, text(request.id))),
                      h('span', { className: 'gbb-request-duration' }, duration(request.durationMs))),
                    h(Values, { entries: [[tr('requestId'), mono(request.id)], [tr('startedAt'), date(request.startedAt)], [tr('finishedAt'), date(request.finishedAt)],
                      [tr('duration'), duration(request.durationMs)], [tr('source'), requestSource(request.source, tr)], [tr('status'), tr(status[0])],
                      [tr('errorCode'), mono(code(request.errorCode))], [tr('inputChars'), number(request.inputChars)], [tr('outputChars'), number(request.outputChars)]] })));
                })))));
        }
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: SECTION, order: 80, label: () => t('nav'), locale: NS,
        }, StatusPanel));
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon', id: SECTION, order: 80,
        }, NavIcon));
      },
    };
  },
});
