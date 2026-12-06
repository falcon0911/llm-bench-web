/* app.js — UI, 编排, 图表, 历史记录 */
(function () {
  'use strict';
  const B = window.Bench;
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));

  const state = {
    running: false, aborted: false, cells: [], config: null,
    runId: '', startedAt: 0, done: 0, total: 0,
    charsPerToken: 4, history: [], view: 'live',
    streamAbort: null, external: null, mode: 'direct', networkLatencyMs: 0, savedRunnerUrl: ''
  };

  const COLORS = ['#4f8cff', '#22d3ee', '#a78bfa', '#34d399', '#f5b942', '#f87171', '#f472b6', '#93c5fd'];
  const HIST_KEY = 'llm_bench_web_history_v1';
  const CONN_KEY = 'llm_bench_web_connection_v1';
  const MAX_HISTORY = 8;

  document.addEventListener('DOMContentLoaded', init);

  function init() {
    bind();
    loadHistory();
    applyDefaults();
    restoreConnection();
    applyQuery();
    maybeAutoRunner();
    syncMode();
    updateUrlPreview();
    updateHistoryBadge();
    renderAll();
    window.addEventListener('resize', debounce(() => renderCharts(), 160));
    $('#log').innerHTML = '';
    log('就绪。连接服务后可先「测试连接」，再开始矩阵压测。', 'info');
  }

  function bind() {
    $('#host').addEventListener('input', updateUrlPreview);
    $('#path').addEventListener('input', updateUrlPreview);
    $('#runMode').addEventListener('change', syncMode);
    $('#btnModels').addEventListener('click', fetchModels);
    $('#btnTest').addEventListener('click', testConnection);
    $('#btnStart').addEventListener('click', startRun);
    $('#btnStop').addEventListener('click', stopRun);
    $('#btnCsv').addEventListener('click', exportCsv);
    $('#btnJson').addEventListener('click', exportJson);
    $('#btnMd').addEventListener('click', copyMarkdown);
    $('#btnHelp').addEventListener('click', openHelp);
    $('#btnHistory').addEventListener('click', openHistory);
    $('#modalClose').addEventListener('click', closeModal);
    $('#modal').addEventListener('click', e => { if (e.target.id === 'modal') closeModal(); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });
    $('#btnClearLog').addEventListener('click', () => { $('#log').innerHTML = ''; });
    $('#btnRunnerCheck').addEventListener('click', checkRunner);
    ['#host', '#path', '#apiKey', '#model', '#runnerUrl'].forEach(sel => {
      $(sel).addEventListener('input', saveConnection);
    });
    ['#runMode', '#rememberConn'].forEach(sel => {
      $(sel).addEventListener('change', () => {
        if (sel === '#rememberConn' && !$('#rememberConn').checked) {
          clearConnection(true);
          return;
        }
        syncMode();
        saveConnection();
      });
    });
    $('#btnForget').addEventListener('click', () => clearConnection(false));
    $$('#chartsCard canvas').forEach(canvas => {
      canvas.addEventListener('mousemove', onChartMove);
      canvas.addEventListener('mouseleave', hideTooltip);
    });
  }

  /* ---------------- config ---------------- */

  function clampInt(value, min, max, label) {
    const n = parseInt(value, 10);
    if (!Number.isFinite(n) || n < min || n > max) throw new Error(label + ' 需在 ' + min + '~' + max + ' 之间');
    return n;
  }

  function readConfig() {
    const host = $('#host').value.trim();
    const path = $('#path').value.trim() || '/v1/chat/completions';
    const url = B.endpointUrl(host, path);
    const model = $('#model').value.trim();
    if (!model) throw new Error('请先填写或「拉取模型」');
    const mode = $('#runMode').value;
    const runnerUrl = $('#runnerUrl').value.trim().replace(/\/+$/, '');
    if (mode === 'runner' && !/^https?:\/\//.test(runnerUrl)) throw new Error('Runner 地址需要 http(s)://');
    const timeoutSec = clampInt($('#timeout').value, 5, 3600, '超时');
    return {
      mode: mode, host: host, path: path, url: url, runnerUrl: runnerUrl,
      apiKey: $('#apiKey').value.trim(), model: model,
      concurrency: B.parseNumList($('#concurrency').value, 1, 512),
      contexts: B.parseNumList($('#contexts').value, 0, 1048576),
      outputTokens: clampInt($('#maxTokens').value, 1, 32768, '输出 tokens'),
      repeats: clampInt($('#repeats').value, 1, 10, '每格重复'),
      timeoutSec: timeoutSec,
      timeoutMs: timeoutSec * 1000,
      cooldownMs: clampInt($('#cooldown').value, 0, 60000, '冷却'),
      ignoreEos: $('#ignoreEos').checked,
      warmup: $('#warmup').checked,
      calibrate: $('#calibrate').checked,
      loopGuard: $('#loopGuard').checked,
      stream: true
    };
  }

  function updateUrlPreview() {
    try {
      const host = $('#host').value.trim();
      if (!host) { $('#urlPreview').textContent = '—'; return; }
      $('#urlPreview').textContent = B.endpointUrl(host, $('#path').value.trim());
    } catch (e) { $('#urlPreview').textContent = '—'; }
  }

  function syncMode() {
    state.mode = $('#runMode').value;
    document.body.dataset.mode = state.mode;
    const pill = $('#modePill');
    if (state.mode === 'runner') { pill.textContent = '本地 Runner'; pill.classList.add('runner'); }
    else { pill.textContent = '浏览器直连'; pill.classList.remove('runner'); }
  }

  function restoreConnection() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(CONN_KEY) || 'null'); }
    catch (e) { saved = null; }
    if (!saved) return;
    const set = (id, key) => { if (saved[key] !== undefined && saved[key] !== null) $('#' + id).value = saved[key]; };
    set('host', 'host'); set('path', 'path'); set('apiKey', 'apiKey'); set('model', 'model');
    set('runnerUrl', 'runnerUrl');
    if (saved.mode) $('#runMode').value = saved.mode;
    state.savedRunnerUrl = saved.runnerUrl || '';
    $('#rememberConn').checked = true;
    updateUrlPreview();
    log('已恢复上次连接（含 API Key，仅存本机浏览器）', 'info');
  }

  function saveConnection() {
    if (!$('#rememberConn') || !$('#rememberConn').checked) return;
    const data = {
      host: $('#host').value, path: $('#path').value, apiKey: $('#apiKey').value,
      model: $('#model').value, mode: $('#runMode').value, runnerUrl: $('#runnerUrl').value
    };
    try { localStorage.setItem(CONN_KEY, JSON.stringify(data)); }
    catch (e) { /* 隐私模式或配额满时静默失败 */ }
  }

  function clearConnection(silent) {
    localStorage.removeItem(CONN_KEY);
    state.savedRunnerUrl = '';
    $('#apiKey').value = '';
    if (!silent) toast('已清除本机保存的连接与 API Key');
    else toast('已关闭记忆，并清除本机 Key');
  }

  function applyDefaults() {
    const d = Object.assign({}, window.BENCH_DEFAULTS || {}, window.BENCH_DEFAULTS_LOCAL || {});
    const set = (id, key) => { if (d[key] !== undefined && d[key] !== null) $('#' + id).value = d[key]; };
    set('host', 'host'); set('path', 'path'); set('model', 'model');
    set('concurrency', 'concurrency'); set('contexts', 'contexts');
    set('maxTokens', 'maxTokens'); set('repeats', 'repeats');
    set('timeout', 'timeout'); set('cooldown', 'cooldown');
    set('runnerUrl', 'runnerUrl'); set('apiKey', 'apiKey');
    if (d.mode) $('#runMode').value = d.mode;
    updateUrlPreview();
  }

  function maybeAutoRunner() {
    const q = new URLSearchParams(location.search);
    // 直接打开 runner 托管的页面时，默认就是 Runner 模式，省一次切换
    if (!q.has('runMode') && location.port === '18787') $('#runMode').value = 'runner';
    if (q.has('runnerUrl')) return;
    const h = location.hostname;
    if (!h || h === 'localhost' || h === '::1') return;
    const isPrivate = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.)/.test(h) || /\.local$/i.test(h);
    if (!isPrivate) {
      // 公网页面默认浏览器直连；Runner 模式需要访问者本机有 Python Runner
      if (!$('#runMode').value || $('#runMode').value === 'runner') $('#runMode').value = 'direct';
      return;
    }
    if (state.savedRunnerUrl && !q.has('runnerUrl')) return;
    $('#runnerUrl').value = location.port === '18787'
      ? location.origin
      : (location.protocol + '//' + h + ':18787');
  }

  function applyQuery() {
    const q = new URLSearchParams(location.search);
    const set = (id, key) => { if (q.has(key)) $('#' + id).value = q.get(key); };
    set('host', 'host'); set('path', 'path'); set('model', 'model');
    set('concurrency', 'conc'); set('contexts', 'ctx'); set('maxTokens', 'max');
    set('repeats', 'reps'); set('timeout', 'timeout'); set('cooldown', 'cooldown'); set('runnerUrl', 'runnerUrl');
    set('runMode', 'mode');
    if (q.get('runner') === '1') $('#runMode').value = 'runner';
    updateUrlPreview();
    if (q.get('autorun') === '1') setTimeout(() => $('#btnStart').click(), 350);
  }

  /* ---------------- models / connection ---------------- */

  async function fetchModels() {
    const host = $('#host').value.trim();
    const path = $('#path').value.trim();
    if (!host) return toast('先填服务器地址');
    const url = B.modelsUrl(host, path);
    log('拉取模型列表：' + url, 'info');
    try {
      const headers = {};
      const key = $('#apiKey').value.trim();
      if (key) headers['Authorization'] = 'Bearer ' + key;
      const resp = await fetch(url, { headers: headers });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const data = await resp.json();
      const list = (data.data || data.models || []).map(x => x.id || x.name || x.model).filter(Boolean);
      const dl = $('#modelOptions');
      dl.innerHTML = list.map(id => '<option value="' + escapeAttr(id) + '"></option>').join('');
      if (!$('#model').value && list.length) $('#model').value = list[0];
      log('拿到 ' + list.length + ' 个模型' + (list.length ? '：' + list.slice(0, 6).join(', ') + (list.length > 6 ? ' …' : '') : ''), list.length ? 'ok' : 'warn');
      toast(list.length ? '模型列表已更新' : '接口返回了空列表');
    } catch (e) {
      log('拉取模型失败：' + e.message, 'err');
      toast('拉取失败：' + e.message);
    }
  }

  async function testConnection() {
    const status = $('#connStatus');
    try {
      const cfg = readConfig();
      status.textContent = '测试中…'; status.className = 'inline-status';
      const prompt = B.buildPrompt(32, 'ping-' + Date.now(), 4);
      const r = await B.request(Object.assign({}, cfg, { stream: false, maxTokens: 8, loopGuard: false, timeoutMs: 30000 }), prompt);
      if (r.ok) {
        status.textContent = 'OK · TTFT ' + fmtMs(r.ttftMs) + ' · ' + (r.outputTokens || 0) + ' tok';
        status.className = 'inline-status ok';
        log('连接正常：' + cfg.url + ' · 模型 ' + cfg.model + ' · TTFT ' + fmtMs(r.ttftMs), 'ok');
      } else {
        status.textContent = '失败：' + r.error;
        status.className = 'inline-status err';
        log('连接失败：' + r.error, 'err');
      }
    } catch (e) {
      status.textContent = '失败：' + e.message;
      status.className = 'inline-status err';
      toast(e.message);
    }
  }

  async function checkRunner() {
    const base = $('#runnerUrl').value.trim().replace(/\/+$/, '');
    try {
      const resp = await fetch(base + '/api/health');
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const data = await resp.json();
      toast('Runner 在线 · v' + (data.version || '?'));
      log('Runner 在线：' + base + ' · v' + (data.version || '?'), 'ok');
    } catch (e) {
      toast('Runner 不可用：' + e.message);
      log('Runner 检测失败：' + base + ' · ' + e.message, 'err');
    }
  }

  /* ---------------- run orchestration ---------------- */

  async function startRun() {
    if (state.running) return;
    let cfg;
    try { cfg = readConfig(); } catch (e) { toast(e.message); log(e.message, 'err'); return; }
    saveConnection();

    state.running = true; state.aborted = false; state.cells = []; state.view = 'live';
    state.config = cfg; state.startedAt = Date.now(); state.done = 0;
    state.total = cfg.concurrency.length * cfg.contexts.length * cfg.repeats;
    state.charsPerToken = 4;
    state.networkLatencyMs = 0;
    state.runId = 'r' + Date.now().toString(36);
    state.external = new AbortController();
    state.streamAbort = null;
    cfg.externalSignal = state.external.signal;
    cfg.runId = state.runId;

    setRunningUI(true);
    updateProgress(0, state.total);
    $('#stats').classList.remove('dim');
    renderAll();
    document.title = '⏳ 压测中 · LLM 推理矩阵压测台';
    log('开始：' + cfg.model + ' @ ' + cfg.url, 'info');
    log('矩阵 ' + cfg.concurrency.join('/') + ' 并发 × ' + cfg.contexts.map(fmtCtx).join('/') + ' 上下文 · 输出 ' + cfg.outputTokens + ' tok · 每格 ' + cfg.repeats + ' 次', 'info');
    log('Aggregate decode 使用公共窗口：等本格所有请求出首 token 后再采样（对齐 benchmark_ds41_decode.py）', 'info');

    try {
      if (cfg.mode === 'runner') await runWithRunner(cfg);
      else await runDirect(cfg);
      if (!state.aborted) finishRun(false);
      else finishRun(false);
    } catch (e) {
      log('运行终止：' + (e && e.message ? e.message : e), 'err');
      toast('运行终止：' + (e && e.message ? e.message : e));
      finishRun(true);
    } finally {
      state.running = false;
      setRunningUI(false);
    }
  }

  async function runDirect(cfg) {
    state.networkLatencyMs = await measureNetworkLatency(cfg);
    if (state.networkLatencyMs > 0) {
      log('网络延迟（/models 探针）：' + state.networkLatencyMs.toFixed(2) + ' ms（仅记录，不扣 prefill）', 'info');
    } else {
      log('网络延迟探针为 0（/models 不可达或无 CORS）', 'warn');
    }
    if (cfg.calibrate) await calibrate(cfg);
    if (cfg.warmup) await warmup(cfg);
    for (const ctx of cfg.contexts) {
      for (const conc of cfg.concurrency) {
        for (let rep = 0; rep < cfg.repeats; rep++) {
          if (state.aborted) return;
          const cell = await runCell(cfg, conc, ctx, rep);
          if (!cell) return;
          state.cells.push(cell);
          state.done++;
          afterCell(cell);
          if (state.aborted) return;
          await sleep(cfg.cooldownMs);
        }
      }
    }
  }

  async function measureNetworkLatency(cfg) {
    let url;
    try { url = B.modelsUrl(cfg.host, cfg.path); } catch (e) { return 0; }
    const samples = [];
    for (let i = 0; i < 3; i++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      const t0 = performance.now();
      try {
        const resp = await fetch(url, { headers: B.buildHeaders(cfg), signal: ctrl.signal, cache: 'no-store' });
        await resp.text();
        if (resp.ok) samples.push(performance.now() - t0);
      } catch (e) { /* 探针失败按 0 处理 */ }
      finally { clearTimeout(timer); }
    }
    if (!samples.length) return 0;
    let sorted = samples.slice().sort((a, b) => a - b);
    if (sorted.length >= 3) sorted = sorted.slice(1, -1);
    return sorted.reduce((a, b) => a + b, 0) / sorted.length;
  }

  async function calibrate(cfg) {
    log('校准提示词 token 比例…', 'info');
    const probe = B.buildPrompt(512, 'calib-' + Date.now(), 4);
    const r = await B.request(Object.assign({}, cfg, { stream: false, maxTokens: 1, ignoreEos: false, loopGuard: false, timeoutMs: 90000 }), probe);
    if (r.ok && r.promptTokenSource === 'usage' && r.promptTokens > 0) {
      const ratio = probe.length / r.promptTokens;
      if (ratio > 1 && ratio < 12) {
        state.charsPerToken = ratio;
        log('校准完成：1 token ≈ ' + ratio.toFixed(2) + ' 字符（提示词按此生成）', 'ok');
        return;
      }
    }
    log('校准未拿到 usage.prompt_tokens，退回 4 字符/token 估算', 'warn');
  }

  async function warmup(cfg) {
    log('预热中…', 'info');
    const prompt = B.buildPrompt(256, 'warm-' + Date.now(), state.charsPerToken);
    const r = await B.request(Object.assign({}, cfg, { maxTokens: 16, loopGuard: false }), prompt);
    if (r.ok) log('预热完成 · TTFT ' + fmtMs(r.ttftMs), 'ok');
    else log('预热失败（继续测试）：' + r.error, 'warn');
  }

  async function runCell(cfg, conc, ctx, rep) {
    const label = conc + 'C × ' + fmtCtx(ctx) + (cfg.repeats > 1 ? ' #' + (rep + 1) : '');
    log('▶ ' + label + ' 开始…', 'info');
    const tasks = [];
    for (let i = 0; i < conc; i++) {
      const seed = cfg.runId + '-' + ctx + '-' + conc + '-' + rep + '-' + i + '-' + Math.random().toString(36).slice(2, 7);
      const prompt = B.buildPrompt(ctx, seed, state.charsPerToken);
      tasks.push(B.request(cfg, prompt).then(r => { r.index = i; return r; }));
    }
    const results = await Promise.all(tasks);
    const cell = B.aggregateCell(results, conc, ctx, state.networkLatencyMs);
    cell.repeat = rep;
    cell.label = label;
    if (state.aborted) { cell.cancelled = true; cell.status = 'cancelled'; }
    return cell;
  }

  function afterCell(cell) {
    const m = cell.metrics;
    updateProgress(state.done, state.total);
    renderStats(); renderMatrix(); renderTable(); renderCharts();
    const eff = fmtEff(cell);
    if (cell.status === 'error' || cell.status === 'partial') {
      log('✖ ' + cell.label + ' · 成功 ' + m.ok + '/' + m.count + ' · 首个错误：' + firstError(cell), 'err');
    } else if (cell.status === 'loop') {
      log('⚠ ' + cell.label + ' · 检测到输出死循环，已熔断', 'warn');
    } else {
      log('✓ ' + cell.label + ' · TTFT 平均 ' + fmtMs(m.ttftAvg) + ' · ITL 平均 ' + fmtMs(m.itlAvg) +
          ' · Prefill ' + fmtCompact(m.prefillTps) + ' tok/s · 单流 ' + fmtNum(m.streamTps) + ' tok/s · Aggregate decode ' + fmtNum(m.wallTps) + ' tok/s · ' + eff, 'ok');
    }
  }

  async function runWithRunner(cfg) {
    const base = cfg.runnerUrl;
    log('Runner 模式：' + base, 'info');
    const payload = {
      host: cfg.host, path: cfg.path, apiKey: cfg.apiKey, model: cfg.model,
      concurrency: cfg.concurrency, contexts: cfg.contexts, outputTokens: cfg.outputTokens,
      repeats: cfg.repeats, timeoutSec: cfg.timeoutSec, cooldownMs: cfg.cooldownMs,
      ignoreEos: cfg.ignoreEos, warmup: cfg.warmup, calibrate: cfg.calibrate,
      loopGuard: cfg.loopGuard, stream: true
    };
    const resp = await fetch(base + '/api/run', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!resp.ok) throw new Error('Runner HTTP ' + resp.status + ' ' + (await resp.text()).slice(0, 200));
    const info = await resp.json();
    state.runId = info.runId;
    if (info.total) { state.total = info.total; updateProgress(0, state.total); }
    state.streamAbort = new AbortController();
    const eventsResp = await fetch(base + '/api/events?runId=' + encodeURIComponent(info.runId), { signal: state.streamAbort.signal });
    if (!eventsResp.ok) throw new Error('Runner 事件流 HTTP ' + eventsResp.status);
    let streamError = null;
    await consumeSse(eventsResp, (type, data) => {
      if (type === 'log') log(data.message, data.level || 'info');
      else if (type === 'cell') {
        const cell = data.cell;
        cell.label = cell.concurrency + 'C × ' + fmtCtx(cell.contextTokens) + (cfg.repeats > 1 ? ' #' + ((cell.repeat || 0) + 1) : '');
        state.cells.push(cell); state.done++;
        state.total = data.total || state.total;
        afterCell(cell);
      } else if (type === 'error') { streamError = data.message; }
    });
    if (streamError) throw new Error(streamError);
  }

  async function consumeSse(resp, onEvent) {
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      buf += decoder.decode(step.value, { stream: true }).replace(/\r\n/g, '\n');
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
        let type = 'message', data = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) type = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        if (!data) continue;
        try { onEvent(type, JSON.parse(data)); } catch (e) { /* ignore malformed */ }
      }
    }
  }

  function stopRun() {
    if (!state.running) return;
    state.aborted = true;
    log('已请求停止…', 'warn');
    try { if (state.external) state.external.abort(); } catch (e) {}
    try { if (state.streamAbort) state.streamAbort.abort(); } catch (e) {}
    if (state.config && state.config.mode === 'runner') {
      fetch(state.config.runnerUrl + '/api/cancel', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: state.runId })
      }).catch(() => {});
    }
  }

  function finishRun(failed) {
    const cells = state.cells;
    const valid = cells.filter(c => c.metrics && c.metrics.ok > 0);
    if (valid.length) {
      const peak = Math.max.apply(null, valid.map(c => c.metrics.wallTps || 0));
      log((failed ? '已终止' : '全部完成') + '：' + cells.length + ' 格 · 峰值 Aggregate decode ' + fmtNum(peak) + ' tok/s', failed ? 'warn' : 'ok');
      if (!state.aborted) saveHistory();
    } else if (!state.aborted) {
      log('没有成功的测试格，未保存历史。检查连接、模型名或 CORS。', 'err');
    }
    if (cells.length && !state.aborted) {
      document.title = '✅ ' + cells.length + ' 格完成 · LLM 矩阵压测台';
      toast('压测完成：' + cells.length + ' 格');
    } else {
      document.title = 'LLM 推理矩阵压测台 · 前端直测';
      if (state.aborted) toast('已停止');
    }
    renderAll();
  }

  /* ---------------- rendering ---------------- */

  function renderAll() {
    renderStats(); renderMatrix(); renderTable(); renderCharts(); updateProgress(state.done, state.total);
  }

  function renderStats() {
    const cells = state.cells.filter(c => c.metrics);
    const valid = cells.filter(c => c.metrics.ok > 0);
    if (!valid.length) {
      $('#statTput').textContent = '—'; $('#statPrefill').textContent = '—';
      $('#statTtft').textContent = '—'; $('#statConc').textContent = '—'; $('#statOk').textContent = '—';
      return;
    }
    const peak = Math.max.apply(null, valid.map(c => c.metrics.wallTps || 0));
    const prefillPeak = Math.max.apply(null, valid.map(c => c.metrics.prefillTps || 0));
    const ttfts = valid.map(c => c.metrics.ttftAvg).filter(v => v > 0);
    const maxEff = Math.max.apply(null, valid.map(c => c.metrics.effectiveConcurrency || 0));
    const ok = cells.reduce((s, c) => s + c.metrics.ok, 0);
    const total = cells.reduce((s, c) => s + c.metrics.count, 0);
    $('#statTput').textContent = fmtNum(peak);
    $('#statPrefill').textContent = fmtCompact(prefillPeak);
    $('#statTtft').textContent = ttfts.length ? fmtMs(Math.min.apply(null, ttfts)) : '—';
    $('#statConc').textContent = maxEff.toFixed(1);
    $('#statOk').textContent = total ? Math.round(ok / total * 100) + '%' : '—';
  }

  function renderTable() {
    const tbody = $('#resultBody');
    tbody.innerHTML = '';
    const cells = state.cells.slice().sort((a, b) =>
      a.contextTokens - b.contextTokens || a.concurrency - b.concurrency || (a.repeat || 0) - (b.repeat || 0));
    $('#emptyState').style.display = cells.length ? 'none' : 'block';
    for (const cell of cells) {
      const m = cell.metrics || {};
      const tr = document.createElement('tr');
      const eff = fmtEff(cell);
      const warn = cell.concurrency > 1 && m.effectiveConcurrency < 0.8 * cell.concurrency;
      tr.innerHTML =
        '<td>' + cell.concurrency + '</td>' +
        '<td>' + fmtCtx(cell.contextTokens) + (cell.repeat ? ' <span class="dim">#' + (cell.repeat + 1) + '</span>' : '') + '</td>' +
        '<td class="' + (m.ok < m.count ? 'warn' : '') + '">' + (m.ok || 0) + '/' + (m.count || 0) + '</td>' +
        '<td>' + fmtMs(m.ttftAvg) + '</td>' +
        '<td>' + fmtMs(m.ttftP90) + '</td>' +
        '<td>' + fmtMs(m.itlAvg) + '</td>' +
        '<td>' + fmtMs(m.itlP90) + '</td>' +
        '<td>' + fmtCompact(m.prefillTps) + '</td>' +
        '<td>' + fmtNum(m.streamTps) + '</td>' +
        '<td>' + fmtNum(m.wallTps) + '</td>' +
        '<td class="' + (warn ? 'warn' : '') + '">' + eff + '</td>' +
        '<td>' + statusTag(cell) + '</td>' +
        '<td><button class="detail-btn" type="button">详情</button></td>';
      tr.querySelector('.detail-btn').addEventListener('click', () => showDetail(cell));
      tbody.appendChild(tr);
    }
  }

  function statusTag(cell) {
    if (cell.status === 'cancelled') return '<span class="tag cancelled">已停止</span>';
    if (cell.status === 'loop') return '<span class="tag loop">死循环</span>';
    if (cell.status === 'error') return '<span class="tag error">失败</span>';
    if (cell.status === 'partial') return '<span class="tag partial">部分失败</span>';
    return '<span class="tag ok">成功</span>';
  }

  function fmtEff(cell) {
    const m = cell.metrics || {};
    const eff = Number(m.effectiveConcurrency || 0);
    const c = cell.concurrency;
    if (!c) return '—';
    if (c > 1 && eff < 0.8 * c) return eff.toFixed(1) + '/' + c + ' *';
    return eff.toFixed(1) + '/' + c;
  }

  function firstError(cell) {
    const bad = (cell.requests || []).find(r => !r.ok);
    return bad ? (bad.error || 'unknown') : '';
  }


  function mergeCells(list) {
    const metrics = { count: 0, ok: 0, promptTokens: 0, outputTokens: 0 };
    const keys = ['ttftAvg', 'ttftP50', 'ttftP90', 'ttftP99', 'itlAvg', 'itlP50', 'itlP90', 'itlP99',
      'itlCv', 'streamTps', 'wallTps', 'e2eTps', 'prefillTps', 'effectiveConcurrency', 'successRate'];
    for (const key of keys) {
      const vals = list.map(c => c.metrics ? c.metrics[key] : null).filter(v => Number.isFinite(v));
      metrics[key] = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    }
    for (const c of list) {
      metrics.count += (c.metrics.count || 0);
      metrics.ok += (c.metrics.ok || 0);
      metrics.promptTokens += (c.metrics.promptTokens || 0);
      metrics.outputTokens += (c.metrics.outputTokens || 0);
    }
    const status = list.some(c => c.status === 'loop') ? 'loop'
      : (metrics.ok === 0 ? 'error' : (metrics.ok < metrics.count ? 'partial' : 'ok'));
    return {
      concurrency: list[0].concurrency, contextTokens: list[0].contextTokens, metrics: metrics,
      requests: list[0].requests || [], status: status, repeat: 0, label: list[0].label,
      repeatCount: list.length
    };
  }

  function matrixCellFor(conc, ctx, validOnly) {
    const list = state.cells.filter(c => c.metrics && c.concurrency === conc && c.contextTokens === ctx
      && (!validOnly || c.metrics.ok > 0));
    if (!list.length) return null;
    return list.length === 1 ? list[0] : mergeCells(list);
  }

  function renderMatrix() {
    const head = $('#matrixHead');
    const body = $('#matrixBody');
    if (!head || !body) return;
    head.innerHTML = ''; body.innerHTML = '';
    const cells = state.cells.filter(c => c.metrics);
    const concs = uniq(cells.map(c => c.concurrency)).sort((a, b) => a - b);
    const ctxs = uniq(cells.map(c => c.contextTokens)).sort((a, b) => a - b);
    $('#matrixEmpty').style.display = cells.length ? 'none' : 'block';
    if (!cells.length) return;

    const table = $('#matrixTable');
    const compact = concs.length > 10;
    table.classList.toggle('compact', compact);
    let colgroup = table.querySelector('colgroup');
    if (!colgroup) {
      colgroup = document.createElement('colgroup');
      table.insertBefore(colgroup, table.firstChild);
    }
    if (compact) {
      const per = (87.5 / concs.length).toFixed(4);
      colgroup.innerHTML = '<col style="width:5.5%"><col style="width:6.6%">' +
        concs.map(() => '<col style="width:' + per + '%">').join('');
    } else {
      colgroup.innerHTML = '<col class="ctx-col"><col class="prefill-col">' + concs.map(() => '<col>').join('');
    }

    const trh = document.createElement('tr');
    trh.innerHTML = '<th title="提示词长度 (tokens)">' + (compact ? '上下文' : '提示词长度 (tokens)') + '</th>' +
      '<th title="Prefill at C' + (concs.length ? concs[0] : '?') + '">' + (compact ? 'Prefill' : 'Prefill (C' + (concs.length ? concs[0] : '—') + ')') + '</th>' +
      concs.map(c => '<th>C' + c + '</th>').join('');
    head.appendChild(trh);

    const maxWall = Math.max.apply(null, cells.map(c => c.metrics.wallTps || 0).concat([1]));
    for (const ctx of ctxs) {
      const tr = document.createElement('tr');
      const base = matrixCellFor(concs[0], ctx);
      const bm = base ? base.metrics : null;

      const ctxTd = document.createElement('td');
      ctxTd.className = 'ctx-cell';
      ctxTd.innerHTML = fmtCtx(ctx) + '<small>' +
        (bm && bm.promptTokens ? fmtNum(bm.promptTokens, 0) + ' tok' : '&nbsp;') + '</small>';
      tr.appendChild(ctxTd);

      const ptd = document.createElement('td');
      ptd.className = 'matrix-cell prefill-cell';
      if (bm && bm.ok > 0) {
        ptd.innerHTML = '<strong>' + fmtCompact(bm.prefillTps) + '</strong><small>TTFT ' + fmtMs(bm.ttftAvg) + '</small>';
        if (base) ptd.addEventListener('click', () => showDetail(base));
      } else {
        ptd.classList.add('empty');
        ptd.textContent = '—';
      }
      tr.appendChild(ptd);

      for (const conc of concs) {
        const cell = matrixCellFor(conc, ctx);
        const td = document.createElement('td');
        td.className = 'matrix-cell';
        if (cell && cell.metrics && cell.metrics.ok > 0) {
          const m = cell.metrics;
          const heat = 0.04 + 0.18 * (m.wallTps || 0) / maxWall;
          td.style.background = 'rgba(79,140,255,' + heat.toFixed(3) + ')';
          if (compact) {
            td.innerHTML = '<strong>' + compactTps(m.wallTps) + '</strong>';
          } else {
            td.innerHTML = '<strong>' + fmtNum(m.wallTps) + '</strong>' +
              '<small><span class="dot ' + cell.status + '"></span>TTFT ' + fmtMs(m.ttftAvg) + ' · ITL ' + fmtMs(m.itlAvg) + '</small>' +
              '<small>P ' + fmtCompact(m.prefillTps) + ' · 单流 ' + fmtNum(m.streamTps) + '</small>';
          }
          td.title = 'C' + conc + ' × ' + fmtCtx(ctx) + '\n' +
            'Aggregate decode ' + fmtNum(m.wallTps) + ' tok/s · 单流 ' + fmtNum(m.streamTps) + ' tok/s\n' +
            'TTFT ' + fmtMs(m.ttftAvg) + ' · ITL ' + fmtMs(m.itlAvg) + ' · Prefill ' + fmtCompact(m.prefillTps) + ' tok/s\n' +
            '点击查看逐请求详情';
          td.addEventListener('click', () => showDetail(cell));
        } else {
          td.classList.add('empty');
          td.innerHTML = cell && cell.status
            ? '<span class="dot ' + cell.status + '"></span>' + (cell.status === 'loop' ? 'loop' : cell.status === 'error' ? '失败' : '—')
            : '—';
          if (cell) {
            td.title = firstError(cell) || '';
            td.addEventListener('click', () => showDetail(cell));
          }
        }
        tr.appendChild(td);
      }
      body.appendChild(tr);
    }
  }

  /* ---------------- charts ---------------- */

  function renderCharts() {
    const cells = state.cells.filter(c => c.metrics && c.metrics.ok > 0);
    const concs = uniq(cells.map(c => c.concurrency)).sort((a, b) => a - b);
    const ctxs = uniq(cells.map(c => c.contextTokens)).sort((a, b) => a - b);

    drawChart($('#chartTtft'), {
      xLabels: ctxs.map(fmtCtx),
      series: concs.map((conc, i) => ({
        name: conc + 'C', color: COLORS[i % COLORS.length],
        values: ctxs.map(ctx => { const c = matrixCellFor(conc, ctx, true); return c ? c.metrics.ttftAvg : null; })
      })),
      fmt: v => fmtMs(v)
    });
    drawChart($('#chartTput'), {
      xLabels: concs.map(String),
      series: ctxs.map((ctx, i) => ({
        name: fmtCtx(ctx), color: COLORS[i % COLORS.length],
        values: concs.map(conc => { const c = matrixCellFor(conc, ctx, true); return c ? c.metrics.wallTps : null; })
      })),
      fmt: v => fmtNum(v) + ' tok/s'
    });
    drawChart($('#chartStream'), {
      xLabels: concs.map(String),
      series: ctxs.map((ctx, i) => ({
        name: fmtCtx(ctx), color: COLORS[i % COLORS.length],
        values: concs.map(conc => { const c = matrixCellFor(conc, ctx, true); return c ? c.metrics.streamTps : null; })
      })),
      fmt: v => fmtNum(v) + ' tok/s'
    });
    drawChart($('#chartItl'), {
      xLabels: concs.map(String),
      series: ctxs.map((ctx, i) => ({
        name: fmtCtx(ctx), color: COLORS[i % COLORS.length],
        values: concs.map(conc => { const c = matrixCellFor(conc, ctx, true); return c ? c.metrics.itlP90 : null; })
      })),
      fmt: v => fmtMs(v)
    });
    drawChart($('#chartPrefill'), {
      xLabels: ctxs.map(fmtCtx),
      series: concs.map((conc, i) => ({
        name: conc + 'C', color: COLORS[i % COLORS.length],
        values: ctxs.map(ctx => { const c = matrixCellFor(conc, ctx, true); return c ? c.metrics.prefillTps : null; })
      })),
      fmt: v => fmtCompact(v) + ' tok/s'
    });
  }

  function drawChart(canvas, opts) {
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = rect.width, h = rect.height;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const series = (opts.series || []).map(s => ({
      name: s.name, color: s.color,
      values: s.values.map(v => (Number.isFinite(v) ? v : null))
    }));
    const all = series.reduce((acc, s) => acc.concat(s.values.filter(v => v !== null)), []);
    if (!all.length) {
      ctx.fillStyle = '#5f6f87'; ctx.font = '12px -apple-system, PingFang SC, sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('暂无数据', w / 2, h / 2);
      canvas._chart = null;
      return;
    }

    const pad = { l: 58, r: 14, t: series.length > 1 ? 34 : 16, b: 30 };
    const plotW = Math.max(10, w - pad.l - pad.r);
    const plotH = Math.max(10, h - pad.t - pad.b);
    const maxRaw = Math.max.apply(null, all);
    const scale = niceScale(maxRaw);
    const maxY = scale.max;
    const n = opts.xLabels.length;
    const xAt = i => pad.l + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW);
    const yAt = v => pad.t + plotH - (Math.max(0, v) / maxY) * plotH;

    ctx.font = '10.5px ui-monospace, SFMono-Regular, Menlo, sans-serif';
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    for (let v = 0; v <= maxY + 1e-9; v += scale.step) {
      const y = yAt(v);
      ctx.strokeStyle = v === 0 ? '#2a3a55' : '#17233a';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(pad.l, y + .5); ctx.lineTo(w - pad.r, y + .5); ctx.stroke();
      ctx.fillStyle = '#5f718c';
      ctx.fillText(axisFmt(v), pad.l - 8, y);
    }
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    const step = Math.max(1, Math.ceil(n / 8));
    for (let i = 0; i < n; i += step) {
      ctx.fillStyle = '#7c8da8';
      ctx.fillText(opts.xLabels[i], xAt(i), h - pad.b + 9);
    }

    // legend
    if (series.length > 1) {
      let x = pad.l, y = 12;
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.font = '10.5px -apple-system, PingFang SC, sans-serif';
      for (const s of series) {
        const label = s.name;
        const tw = ctx.measureText(label).width;
        if (x + tw + 30 > w - pad.r) break;
        ctx.fillStyle = s.color;
        ctx.beginPath(); ctx.arc(x + 3, y, 3, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#93a4bd';
        ctx.fillText(label, x + 10, y);
        x += tw + 26;
      }
    }

    const points = [];
    for (const s of series) {
      ctx.strokeStyle = s.color; ctx.lineWidth = 2; ctx.lineJoin = 'round';
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < s.values.length; i++) {
        const v = s.values[i];
        if (v === null) { started = false; continue; }
        const x = xAt(i), y = yAt(v);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
        points.push({ px: x, py: y, xLabel: opts.xLabels[i], y: v, name: s.name, color: s.color, fmt: opts.fmt });
      }
      ctx.stroke();
      for (let i = 0; i < s.values.length; i++) {
        const v = s.values[i];
        if (v === null) continue;
        const x = xAt(i), y = yAt(v);
        ctx.fillStyle = '#0b1422'; ctx.beginPath(); ctx.arc(x, y, 3.6, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = s.color; ctx.lineWidth = 2; ctx.stroke();
      }
    }
    canvas._chart = { points: points, w: w, h: h };
  }

  function onChartMove(e) {
    const canvas = e.currentTarget;
    const chart = canvas._chart;
    if (!chart) return;
    const rect = canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left, my = e.clientY - rect.top;
    let best = null, bestD = 22 * 22;
    for (const p of chart.points) {
      const dx = p.px - mx, dy = p.py - my, d = dx * dx + dy * dy;
      if (d < bestD) { bestD = d; best = p; }
    }
    const tip = $('#tooltip');
    if (!best) { tip.hidden = true; return; }
    tip.innerHTML = '<b>' + escapeHtml(best.name) + '</b> · ' + escapeHtml(best.xLabel) + '<br>' + escapeHtml(best.fmt ? best.fmt(best.y) : String(best.y));
    tip.hidden = false;
    const left = Math.min(e.clientX + 14, window.innerWidth - 260);
    const top = Math.min(e.clientY + 14, window.innerHeight - 80);
    tip.style.left = left + 'px'; tip.style.top = top + 'px';
  }

  function hideTooltip() { $('#tooltip').hidden = true; }

  function niceScale(v) {
    if (!(v > 0)) return { max: 1, step: 0.25 };
    const raw = v / 4;
    const exp = Math.pow(10, Math.floor(Math.log10(raw)));
    const f = raw / exp;
    const m = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
    const step = m * exp;
    return { max: Math.ceil(v / step) * step, step: step };
  }

  function axisFmt(v) {
    if (!v) return '0';
    if (v >= 1000000) return (v / 1000000).toFixed(1) + 'M';
    if (v >= 1000) return (v / 1000).toFixed(v % 1000 ? 1 : 0) + 'k';
    if (v >= 10) return String(Math.round(v));
    return v.toFixed(1);
  }

  /* ---------------- detail / help / history ---------------- */

  function showDetail(cell) {
    const m = cell.metrics || {};
    const repeatNote = (cell.repeatCount && cell.repeatCount > 1) ? ' · ×' + cell.repeatCount + ' 平均' : '';
    let html = '<div class="formula">' + escapeHtml(cell.label || (cell.concurrency + 'C × ' + fmtCtx(cell.contextTokens))) +
      ' · 输出 ' + fmtNum(m.outputTokens, 0) + ' tok · 提示词 ' + fmtNum(m.promptTokens, 0) + ' tok' + repeatNote + '</div>';
    html += '<table><thead><tr><th>指标</th><th>P50</th><th>P90</th><th>P99</th><th>均值</th></tr></thead><tbody>' +
      '<tr><td>TTFT</td><td>' + fmtMs(m.ttftP50) + '</td><td>' + fmtMs(m.ttftP90) + '</td><td>' + fmtMs(m.ttftP99) + '</td><td>' + fmtMs(m.ttftAvg) + '</td></tr>' +
      '<tr><td>ITL</td><td>' + fmtMs(m.itlP50) + '</td><td>' + fmtMs(m.itlP90) + '</td><td>' + fmtMs(m.itlP99) + '</td><td>' + fmtMs(m.itlAvg) + '</td></tr>' +
      '</tbody></table>';
    html += '<div class="formula">Prefill ' + fmtCompact(m.prefillTps) + ' tok/s (' + fmtMs(m.prefillTimeMs) + ') · 单流 decode ' + fmtNum(m.streamTps) + ' tok/s · Aggregate decode ' + fmtNum(m.wallTps) + ' tok/s · E2E ' + fmtNum(m.e2eTps) +
      ' tok/s · 有效并发 ' + fmtEff(cell) + (m.itlCv != null ? ' · ITL CV ' + fmtNum(m.itlCv) + '%' : '') + '</div>';
    html += '<h4>逐请求</h4><table><thead><tr><th>#</th><th>状态</th><th>TTFT</th><th>输出</th><th>时长</th><th>单流 tok/s</th><th>错误</th></tr></thead><tbody>';
    (cell.requests || []).forEach((r, i) => {
      html += '<tr><td>' + (i + 1) + '</td><td>' + (r.ok ? '成功' : '<span class="warn">失败</span>') + '</td>' +
        '<td>' + fmtMs(r.ttftMs) + '</td><td>' + fmtNum(r.outputTokens, 0) + (r.outputTokenSource === 'estimate' ? '≈' : '') + '</td>' +
        '<td>' + fmtMs(r.endMs - r.startMs) + '</td><td>' + fmtNum(r.streamTps) + '</td><td>' + escapeHtml(r.error || '') + '</td></tr>';
    });
    html += '</tbody></table>';
    if ((cell.requests || []).some(r => r.outputTokenSource === 'estimate')) {
      html += '<p class="hint">≈ 表示服务端未返回 usage.completion_tokens，按字符估算。</p>';
    }
    openModal('测试格详情', html);
  }

  function openHelp() {
    const html = `
      <h4>这个页面测什么</h4>
      <p>从浏览器（或本地 Runner）直接向 OpenAI 兼容接口发压测请求，测的是<strong>客户端视角的端到端推理性能</strong>：网络、网关、排队、引擎全部算在内。</p>
      <h4>指标定义</h4>
      <div class="formula">TTFT = 第一个有效 token 到达时刻 − 请求发出时刻（表格显示平均值）<br>ITL  = 相邻两个流式 chunk 的到达间隔（chunk 可能含多个 token，表格显示平均值）<br>Prefill tok/s = Σ prompt_tokens / max(max(首 token) − min(开始), 1ms)<br>单流 tok/s = (completion_tokens − 1) / max(最后 token − 首 token, 1ms)<br>Aggregate decode = 公共窗口内 token / (min(结束) − max(首 token))<br>E2E tok/s = Σ completion_tokens / (max(结束) − min(开始))<br>有效并发 = Σ(请求时长) / (max(结束) − min(开始))</div>
      <p>Aggregate decode 等所有请求都出首 token 后才开始采样（公共窗口），不会把别人的 prefill 时间算成解码时间，也不做「各请求 tok/s 相加」。</p>
      <h4>提示词如何生成</h4>
      <p>按目标 token 数用固定英文语料填充，并在开头加唯一 nonce，避免前缀缓存命中。若勾选校准，会先发一个探针请求，用服务端返回的 <code>usage.prompt_tokens</code> 反推「字符/token」比例；否则按 4 字符/token 估算。</p>
      <h4>已知边界</h4>
      <ul>
        <li><strong>浏览器直连</strong>：HTTP/1.1 下单域名约 6 个并发连接，超过会排队；高并发请用本地 Runner（Python 线程池，无此限制）。</li>
        <li><strong>CORS</strong>：页面域名必须在服务端的允许列表里（vLLM 用 <code>--allowed-origins</code>，或同源部署）。Ollama 需 <code>OLLAMA_ORIGINS</code>。</li>
        <li><strong>API Key</strong>：默认只在页面内存；勾选「记住连接与 API Key」后会以明文存入本机 localStorage，方便下次直接测。公共电脑不要勾选；「清除记忆」会删掉保存的 Key。</li>
        <li><strong>token 精度</strong>：服务端不返回 usage 时，token 数为估算；ITL 是 chunk 间隔，不是严格的逐 token 间隔。</li>
        <li><strong>死循环熔断</strong>：检测末尾周期性重复（周期 ≤64、重复 ≥8 次、长度 ≥512 字符），命中即中止该请求并标记失败。</li>
      </ul>
      <h4>参考</h4>
      <p>指标口径对齐 <a href="https://github.com/local-inference-lab/llm-inference-bench" target="_blank" rel="noreferrer">llm-inference-bench</a> 与 <a href="https://github.com/gengchaogit/llm_speedtest" target="_blank" rel="noreferrer">llm_speedtest</a> 的矩阵/稳态解码方法论。</p>
    `;
    openModal('方法论与边界', html);
  }

  function openHistory() {
    if (!state.history.length) { openModal('历史记录', '<p>还没有保存过测试。完成一次矩阵压测后会自动存到本机浏览器。</p>'); return; }
    let html = '<div class="history-list">';
    for (const rec of state.history) {
      const peak = rec.cells && rec.cells.length ? Math.max.apply(null, rec.cells.map(c => (c.metrics && c.metrics.wallTps) || 0)) : 0;
      html += '<div class="history-item"><div class="ht"><b>' + escapeHtml(rec.model || '?') + ' · ' + rec.cells.length + ' 格</b>' +
        '<small>' + escapeHtml(rec.when) + ' · 峰值 ' + fmtNum(peak) + ' tok/s · ' + escapeHtml(rec.url || '') + '</small></div>' +
        '<div class="row"><button class="btn small" data-load="' + rec.id + '">加载</button>' +
        '<button class="btn small danger" data-del="' + rec.id + '">删除</button></div></div>';
    }
    html += '</div><p class="hint" style="margin-top:14px">历史记录保存在 localStorage，最多 ' + MAX_HISTORY + ' 条；不含 API Key 与提示词原文。</p>';
    openModal('历史记录', html);
    $$('#modalBody [data-load]').forEach(btn => btn.addEventListener('click', () => loadHistory(btn.dataset.load)));
    $$('#modalBody [data-del]').forEach(btn => btn.addEventListener('click', () => deleteHistory(btn.dataset.del)));
  }

  function openModal(title, html) {
    $('#modalTitle').textContent = title;
    $('#modalBody').innerHTML = html;
    $('#modal').classList.remove('hidden');
  }

  function closeModal() { $('#modal').classList.add('hidden'); }

  /* ---------------- history storage ---------------- */

  function loadHistory() {
    try { state.history = JSON.parse(localStorage.getItem(HIST_KEY) || '[]') || []; }
    catch (e) { state.history = []; }
    updateHistoryBadge();
  }

  function updateHistoryBadge() {
    $('#historyCount').textContent = state.history.length;
  }

  function saveHistory() {
    if (!state.cells.length) return;
    const rec = {
      id: 'h' + Date.now().toString(36),
      when: new Date().toLocaleString('zh-CN', { hour12: false }),
      model: state.config.model, url: state.config.url,
      cells: slimCells(state.cells)
    };
    state.history.unshift(rec);
    state.history = state.history.slice(0, MAX_HISTORY);
    try { localStorage.setItem(HIST_KEY, JSON.stringify(state.history)); }
    catch (e) { log('历史记录写入失败（可能超出浏览器配额）：' + e.message, 'warn'); }
    updateHistoryBadge();
  }

  function slimCells(cells) {
    return cells.map(c => ({
      concurrency: c.concurrency, contextTokens: c.contextTokens, status: c.status,
      repeat: c.repeat, label: c.label, metrics: c.metrics,
      requests: (c.requests || []).map(r => Object.assign({}, r, { itls: (r.itls || []).slice(0, 60) }))
    }));
  }

  function loadHistory(id) {
    const rec = state.history.find(r => r.id === id);
    if (!rec) return;
    state.cells = JSON.parse(JSON.stringify(rec.cells));
    state.view = 'history';
    state.config = { model: rec.model, url: rec.url, mode: 'history' };
    state.total = state.cells.length; state.done = state.cells.length;
    closeModal();
    renderAll();
    log('已加载历史记录：' + rec.when + ' · ' + rec.model + ' · ' + rec.cells.length + ' 格（只读）', 'info');
    document.title = '📚 历史 · ' + rec.model;
  }

  function deleteHistory(id) {
    state.history = state.history.filter(r => r.id !== id);
    try { localStorage.setItem(HIST_KEY, JSON.stringify(state.history)); } catch (e) {}
    updateHistoryBadge();
    openHistory();
  }

  /* ---------------- exports ---------------- */

  function exportCsv() {
    if (!state.cells.length) return toast('还没有数据');
    const rows = [[
      'concurrency', 'context_tokens', 'repeat', 'ok', 'total', 'ttft_avg_ms', 'ttft_p50_ms', 'ttft_p90_ms',
      'itl_avg_ms', 'itl_p50_ms', 'itl_p90_ms', 'prefill_ms', 'prefill_tps', 'decode_ms',
      'stream_tps', 'aggregate_decode_tps', 'e2e_tps', 'effective_concurrency', 'network_latency_ms',
      'prompt_tokens', 'output_tokens', 'status'
    ]];
    for (const c of state.cells) {
      const m = c.metrics || {};
      rows.push([c.concurrency, c.contextTokens, (c.repeat || 0) + 1, m.ok, m.count,
        round(m.ttftAvg), round(m.ttftP50), round(m.ttftP90), round(m.itlAvg), round(m.itlP50), round(m.itlP90),
        round(m.prefillTimeMs), round(m.prefillTps, 2), round(m.decodeTimeMs),
        round(m.streamTps, 2), round(m.wallTps, 2), round(m.e2eTps, 2), round(m.effectiveConcurrency, 2),
        round(m.networkLatencyMs), m.promptTokens, m.outputTokens, c.status]);
    }
    const csv = '\ufeff' + rows.map(r => r.join(',')).join('\n');
    download('llm-bench-' + stamp() + '.csv', csv, 'text/csv');
  }

  function exportJson() {
    if (!state.cells.length) return toast('还没有数据');
    const payload = {
      generatedAt: new Date().toISOString(),
      config: state.config ? {
        model: state.config.model, url: state.config.url, outputTokens: state.config.outputTokens,
        concurrency: state.config.concurrency, contexts: state.config.contexts
      } : null,
      cells: state.cells
    };
    download('llm-bench-' + stamp() + '.json', JSON.stringify(payload, null, 2), 'application/json');
  }

  async function copyMarkdown() {
    if (!state.cells.length) return toast('还没有数据');
    const sorted = state.cells.slice().sort((a, b) => a.contextTokens - b.contextTokens || a.concurrency - b.concurrency);
    let md = '| 并发 | 上下文 | TTFT 平均 | ITL 平均 | Prefill tok/s | 单流 tok/s | Aggregate decode | 有效并发 |\n|---|---|---|---|---|---|---|---|\n';
    for (const c of sorted) {
      const m = c.metrics || {};
      md += '| ' + c.concurrency + ' | ' + fmtCtx(c.contextTokens) + ' | ' + fmtMs(m.ttftAvg) + ' | ' + fmtMs(m.itlAvg) +
        ' | ' + fmtCompact(m.prefillTps) + ' | ' + fmtNum(m.streamTps) + ' | ' + fmtNum(m.wallTps) + ' | ' + fmtEff(c) + ' |\n';
    }
    try { await navigator.clipboard.writeText(md); toast('Markdown 已复制'); }
    catch (e) {
      const ta = document.createElement('textarea'); ta.value = md; document.body.appendChild(ta);
      ta.select(); document.execCommand('copy'); ta.remove(); toast('Markdown 已复制');
    }
  }

  function download(name, content, type) {
    const blob = new Blob([content], { type: type + ';charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 400);
  }

  /* ---------------- misc ---------------- */

  function setRunningUI(running) {
    $('#btnStart').disabled = running;
    $('#btnStop').disabled = !running;
    $('#btnStart').textContent = running ? '运行中…' : '▶ 开始矩阵压测';
    ['#host', '#path', '#apiKey', '#model', '#runMode', '#runnerUrl', '#concurrency', '#contexts',
      '#maxTokens', '#repeats', '#timeout', '#cooldown', '#ignoreEos', '#warmup', '#calibrate', '#loopGuard']
      .forEach(sel => { const el = $(sel); if (el) el.disabled = running; });
  }

  function updateProgress(done, total) {
    const pct = total ? Math.min(100, done / total * 100) : 0;
    $('#progressBar').style.width = pct + '%';
    $('#progressText').textContent = total ? done + ' / ' + total + ' 格' : '等待开始';
  }

  function log(msg, cls) {
    const pre = $('#log');
    const line = document.createElement('div');
    const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const ts = document.createElement('span'); ts.className = 't'; ts.textContent = t;
    const body = document.createElement('span'); body.className = cls || '';
    body.textContent = msg;
    line.appendChild(ts); line.appendChild(body);
    pre.appendChild(line);
    while (pre.childNodes.length > 400) pre.removeChild(pre.firstChild);
    pre.scrollTop = pre.scrollHeight;
  }

  let toastTimer = null;
  function toast(msg) {
    let el = $('#toast');
    if (!el) { el = document.createElement('div'); el.id = 'toast'; el.className = 'toast'; document.body.appendChild(el); }
    el.textContent = msg; el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
  function debounce(fn, ms) { let t; return function () { clearTimeout(t); t = setTimeout(fn, ms); }; }
  function uniq(arr) { return Array.from(new Set(arr)); }
  function pick(cells, conc, ctx) { return cells.find(c => c.concurrency === conc && c.contextTokens === ctx); }
  function fmtCtx(n) {
    if (n >= 1048576) return (n / 1048576).toFixed(n % 1048576 ? 2 : 0) + 'M';
    return n >= 1024 ? (n % 1024 === 0 ? n / 1024 : (n / 1024).toFixed(1)) + 'K' : String(n);
  }
  function fmtNum(v, d) { return (v == null || !Number.isFinite(v)) ? '—' : (d == null ? 1 : d) === 0 ? Math.round(v).toLocaleString('en-US') : Number(v).toFixed(d == null ? 1 : d); }
  function fmtCompact(v) {
    if (v == null || !Number.isFinite(v)) return '—';
    if (v >= 1000000) return (v / 1000000).toFixed(1) + 'M';
    if (v >= 10000) return (v / 1000).toFixed(1) + 'k';
    if (v >= 1000) return (v / 1000).toFixed(1) + 'k';
    return v.toFixed(0);
  }
  function compactTps(v) {
    if (v == null || !Number.isFinite(v)) return '—';
    if (v >= 10000) return (v / 1000).toFixed(1) + 'k';
    return String(Math.round(v));
  }
  function fmtMs(v) { if (v == null || !Number.isFinite(v)) return '—'; if (v >= 1000) return (v / 1000).toFixed(2) + 's'; if (v < 10) return v.toFixed(1) + 'ms'; return v.toFixed(0) + 'ms'; }
  function round(v, d) { return (v == null || !Number.isFinite(v)) ? '' : Number(v).toFixed(d == null ? 2 : d); }
  function stamp() { const d = new Date(); const p = n => String(n).padStart(2, '0'); return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()); }
  function escapeHtml(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function escapeAttr(s) { return escapeHtml(s); }
})();
