/* bench.js — 前端直测核心：提示词、流式请求、指标聚合。暴露 window.Bench */
(function (global) {
  'use strict';

  const SENTENCES = [
    'Distributed systems trade consistency for availability under network partitions.',
    'A scheduler must balance queue depth, KV cache pressure, and tail latency.',
    'Batching improves accelerator utilization but can inflate time to first token.',
    'Paged attention stores key and value blocks in non-contiguous memory pages.',
    'Continuous batching admits new requests as soon as a sequence slot frees up.',
    'Prefill is compute bound while decode is memory bandwidth bound on modern GPUs.',
    'Speculative decoding uses a draft model to propose several tokens per step.',
    'Quantization reduces weight precision and lowers memory bandwidth per token.',
    'Tensor parallelism splits attention heads and feed-forward layers across devices.',
    'Pipeline parallelism stages layers and streams micro-batches between devices.',
    'Prefix caching reuses computed KV blocks for prompts that share a prefix.',
    'Chunked prefill interleaves long prompt processing with ongoing decode steps.',
    'The tail of a latency distribution often hides scheduler stalls and preemption.',
    'Little law relates concurrency, throughput, and the average time in system.',
    'A token budget is a contract between the client and the serving engine.',
    'Monitoring queue length and cache occupancy reveals saturation before SLAs break.',
    'Eviction policies decide which KV blocks survive when memory becomes scarce.',
    'Structured output grammars constrain sampling to a valid token sequence.',
    'Tool calling turns a language model into a planner over external functions.',
    'Observability requires correlated traces across routers, engines, and clients.',
    'Network round trips dominate latency for remote and cross-region endpoints.',
    'Streaming responses expose inter-token latency that aggregate metrics hide.',
    'Warmup requests populate kernel autotuning caches and stabilize measurement.',
    'Concurrency sweeps distinguish capacity limits from per-request speed.',
    'Context sweeps show how attention cost grows with sequence length.',
    'A benchmark must report failures instead of silently converting them to zeros.',
    'Client side timing includes the network path that server metrics cannot see.',
    'Repetition loops can produce impressive but meaningless token throughput.',
    'Deterministic prompts make runs comparable but risk prefix cache hits.',
    'A unique nonce at the start of each prompt prevents accidental cache reuse.',
    'Throughput and latency form a Pareto frontier that operators navigate daily.',
    'Capacity planning needs both steady state saturation and burst behavior.',
    'Graceful draining avoids losing in-flight requests during a deployment.',
    'Autoscaling signals should reflect queue time, not only GPU utilization.',
    'Model quality evaluations are separate from serving performance evaluations.',
    'A single number cannot describe an inference service, a matrix can.'
  ];

  function hashSeed(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }

  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function makeFiller(chars, seed) {
    if (chars <= 0) return '';
    const rnd = mulberry32(seed);
    const parts = [];
    let total = 0;
    while (total < chars + 80) {
      const s = SENTENCES[Math.floor(rnd() * SENTENCES.length)] + ' ';
      parts.push(s); total += s.length;
    }
    return parts.join('').slice(0, chars);
  }

  function estimateTokens(text) {
    if (!text) return 0;
    const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]/g) || []).length;
    const rest = text.length - cjk;
    return cjk + Math.ceil(rest / 4);
  }

  function buildPrompt(targetTokens, seedStr, charsPerToken) {
    const instruction = 'You are participating in an inference benchmark. Continue writing a detailed, coherent technical article about distributed systems. Do not stop early and do not repeat yourself.';
    const nonce = '[bench ' + seedStr + '] ';
    const targetChars = Math.max(0, Math.round(Number(targetTokens) * (charsPerToken || 4)));
    const fillerChars = Math.max(0, targetChars - instruction.length - nonce.length);
    return nonce + instruction + '\n\n' + makeFiller(fillerChars, hashSeed(seedStr));
  }

  function detectLoop(text) {
    if (!text || text.length < 512) return null;
    const tail = text.slice(-4096);
    const maxP = 64;
    for (let p = 1; p <= maxP; p++) {
      if (tail.length < p * 8) continue;
      const block = tail.slice(-p);
      let reps = 0;
      for (let end = tail.length; end - p >= 0; end -= p) {
        if (tail.slice(end - p, end) === block) reps++; else break;
      }
      if (reps >= 8 && reps * p >= 512) return { period: p, reps: reps };
    }
    return null;
  }

  function percentile(values, p) {
    if (!values || !values.length) return null;
    const arr = values.slice().sort((a, b) => a - b);
    const idx = (arr.length - 1) * p / 100;
    const lo = Math.floor(idx), hi = Math.ceil(idx);
    if (lo === hi) return arr[lo];
    return arr[lo] + (idx - lo) * (arr[hi] - arr[lo]);
  }

  function mean(values) {
    if (!values || !values.length) return null;
    return values.reduce((a, b) => a + b, 0) / values.length;
  }

  function normalizeHost(v) {
    let s = String(v || '').trim();
    if (!s) throw new Error('服务器地址不能为空');
    if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
    return s.replace(/\/+$/, '');
  }

  function endpointUrl(host, path) {
    const h = normalizeHost(host);
    const p = String(path || '').trim();
    try {
      const u = new URL(h);
      if (u.pathname && u.pathname !== '/' && /(completions|chat|generate)/i.test(u.pathname)) return h;
      return h + (p ? (p.startsWith('/') ? p : '/' + p) : '');
    } catch (e) {
      return h + (p ? (p.startsWith('/') ? p : '/' + p) : '');
    }
  }

  function modelsUrl(host, path) {
    const ep = new URL(endpointUrl(host, path));
    if (ep.pathname.includes('/api/chat')) return ep.origin + '/api/tags';
    let p = ep.pathname.replace(/\/chat\/completions.*$/, '').replace(/\/completions.*$/, '');
    if (p && !p.endsWith('/v1') && p.includes('/v1')) p = p.slice(0, p.indexOf('/v1') + 3);
    return ep.origin + (p || '/v1') + '/models';
  }

  function parseNumList(str, min, max) {
    const vals = String(str || '').split(/[,，\s]+/).map(token => {
      const m = String(token).trim().match(/^(\d+(?:\.\d+)?)([kKmM])?$/);
      if (!m) return NaN;
      let n = parseFloat(m[1]);
      if (m[2]) n *= m[2].toLowerCase() === 'k' ? 1024 : 1048576;
      return Math.round(n);
    }).filter(n => Number.isFinite(n));
    const out = [...new Set(vals)].filter(n => n >= min && n <= max).sort((a, b) => a - b);
    if (!out.length) throw new Error('列表为空或数值越界');
    return out;
  }

  function buildHeaders(cfg) {
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.apiKey) headers['Authorization'] = 'Bearer ' + cfg.apiKey;
    return headers;
  }

  function buildBody(cfg, promptText) {
    const isOllama = /\/api\/chat/.test(cfg.url);
    const messages = [{ role: 'user', content: promptText }];
    if (isOllama) {
      return {
        model: cfg.model, messages: messages, stream: !!cfg.stream,
        options: { temperature: 0, num_predict: Math.max(1, cfg.maxTokens) }
      };
    }
    const body = {
      model: cfg.model, messages: messages, temperature: 0,
      max_tokens: Math.max(1, cfg.maxTokens), stream: !!cfg.stream
    };
    if (cfg.stream) body.stream_options = { include_usage: true };
    if (cfg.ignoreEos) body.ignore_eos = true;
    if (cfg.returnTokenIds !== false) body.return_token_ids = true;
    return body;
  }

  function abortable(promise, signal) {
    if (!signal) return promise;
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new DOMException('aborted', 'AbortError'));
      const onAbort = () => reject(new DOMException('aborted', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(v => { signal.removeEventListener('abort', onAbort); resolve(v); },
                   e => { signal.removeEventListener('abort', onAbort); reject(e); });
    });
  }

  async function fetchChat(cfg, promptText) {
    let body = buildBody(cfg, promptText);
    for (let attempt = 0; attempt < 3; attempt++) {
      const resp = await fetch(cfg.url, {
        method: 'POST', headers: buildHeaders(cfg), body: JSON.stringify(body), signal: cfg.signal
      });
      if (resp.ok) return resp;
      const text = await resp.text().catch(() => '');
      let changed = false;
      if (resp.status === 400 || resp.status === 422) {
        if (/stream_options/i.test(text) && body.stream_options) { delete body.stream_options; changed = true; }
        else if (/ignore_eos/i.test(text) && body.ignore_eos) { delete body.ignore_eos; changed = true; }
        else if (/return_token_ids/i.test(text) && body.return_token_ids) { delete body.return_token_ids; changed = true; }
      }
      if (!changed) {
        const err = new Error('HTTP ' + resp.status + ' ' + text.slice(0, 300));
        err.status = resp.status;
        throw err;
      }
    }
    throw new Error('请求被服务端拒绝（参数不被支持）');
  }

  function applyUsage(result, data) {
    if (!data) return;
    if (data.usage && typeof data.usage === 'object') result.usage = data.usage;
    if (data.prompt_eval_count != null) {
      result.usage = result.usage || {};
      result.usage.prompt_tokens = data.prompt_eval_count;
    }
    if (data.eval_count != null) {
      result.usage = result.usage || {};
      result.usage.completion_tokens = data.eval_count;
    }
    if (data.prompt_eval_duration != null) result.serverPrefillMs = data.prompt_eval_duration / 1e6;
    if (data.eval_duration != null) result.serverDecodeMs = data.eval_duration / 1e6;
  }

  function finalize(result, promptText, cfg) {
    const usage = result.usage || {};
    if (usage.prompt_tokens != null) { result.promptTokens = usage.prompt_tokens; result.promptTokenSource = 'usage'; }
    else { result.promptTokens = estimateTokens(promptText); result.promptTokenSource = 'estimate'; }
    if (usage.completion_tokens != null) { result.outputTokens = usage.completion_tokens; result.outputTokenSource = 'usage'; }
    else { result.outputTokens = estimateTokens((result.content || '') + (result.reasoning || '')); result.outputTokenSource = 'estimate'; }
    result.decodeMs = result.firstMs ? Math.max(result.endMs - result.firstMs, 1) : 0;
    if (!result.firstMs) { result.firstMs = result.endMs; result.ttftMs = result.endMs - result.startMs; }
    const eventSum = result.events.reduce((s, e) => s + e.n, 0);
    if (result.outputTokens > 0 && eventSum > 0 && Math.abs(eventSum - result.outputTokens) > 0.01) {
      const scale = result.outputTokens / eventSum;
      for (const e of result.events) e.n *= scale;
    }
    if (!result.events.length && result.outputTokens > 0) {
      result.events.push({ t: result.firstMs || result.endMs, n: result.outputTokens });
    }
    result.streamTps = result.decodeMs > 0
      ? Math.max(result.outputTokens - 1, 0) / (result.decodeMs / 1000) : 0;
    return result;
  }

  async function request(cfg, promptText) {
    const result = {
      ok: false, loop: false, error: '', content: '', reasoning: '',
      startMs: performance.now(), firstMs: 0, endMs: 0, ttftMs: 0, decodeMs: 0,
      promptTokens: 0, outputTokens: 0, itls: [], events: [], usage: null,
      tokenSource: 'estimate', httpStatus: 0
    };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(5000, cfg.timeoutMs || 600000));
    if (cfg.externalSignal) {
      if (cfg.externalSignal.aborted) ctrl.abort();
      else cfg.externalSignal.addEventListener('abort', () => ctrl.abort(), { once: true });
    }
    const localCfg = Object.assign({}, cfg, { signal: ctrl.signal });
    let lastArrival = 0, checkedLen = 0, chunks = 0;

    try {
      const resp = await fetchChat(localCfg, promptText);
      result.httpStatus = resp.status;
      if (cfg.stream && resp.body) {
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let done = false;
        while (!done) {
          const step = await reader.read();
          if (step.done) break;
          buffer += decoder.decode(step.value, { stream: true });
          let nl;
          while ((nl = buffer.indexOf('\n')) >= 0) {
            let line = buffer.slice(0, nl).replace(/\r$/, '').trim();
            buffer = buffer.slice(nl + 1);
            if (!line) continue;
            if (line.startsWith('data:')) line = line.slice(5).trim();
            if (!line || line === '[DONE]') { if (line === '[DONE]') done = true; continue; }
            if (line[0] !== '{') continue;
            let data;
            try { data = JSON.parse(line); } catch (e) { continue; }
            if (data.error) throw new Error((data.error && data.error.message) || JSON.stringify(data.error));
            applyUsage(result, data);
            const choice = data.choices && data.choices[0];
            const delta = (choice && (choice.delta || choice.message)) || data.message || {};
            const content = delta.content || '';
            const reasoning = delta.reasoning_content || delta.reasoning || '';
            const tokenIds = (choice && choice.token_ids) || delta.token_ids || [];
            if (content || reasoning || (Array.isArray(tokenIds) && tokenIds.length)) {
              const now = performance.now();
              if (!result.firstMs) { result.firstMs = now; result.ttftMs = now - result.startMs; }
              else if (lastArrival) result.itls.push(now - lastArrival);
              lastArrival = now;
              chunks++;
              const n = (Array.isArray(tokenIds) && tokenIds.length) ? tokenIds.length : 1;
              result.events.push({ t: now, n: n });
              if (content) result.content += content;
              if (reasoning) result.reasoning += reasoning;
              if (cfg.loopGuard && result.content.length + result.reasoning.length - checkedLen > 512) {
                checkedLen = result.content.length + result.reasoning.length;
                const loop = detectLoop(result.content + '\n' + result.reasoning);
                if (loop) {
                  result.loop = true;
                  result.loopInfo = loop;
                  try { await reader.cancel(); } catch (e) {}
                  ctrl.abort();
                  throw new Error('输出死循环 (period=' + loop.period + ', reps=' + loop.reps + ')');
                }
              }
            }
            if (data.done === true) { done = true; break; }
          }
        }
      } else {
        const data = await resp.json();
        if (data.error) throw new Error((data.error && data.error.message) || JSON.stringify(data.error));
        applyUsage(result, data);
        const choice = data.choices && data.choices[0];
        const msg = (choice && (choice.message || choice.delta)) || data.message || {};
        result.content = msg.content || data.response || '';
        result.reasoning = msg.reasoning_content || msg.reasoning || '';
        result.endMs = performance.now();
        result.firstMs = result.endMs;
        result.ttftMs = result.endMs - result.startMs;
      }
      if (!result.endMs) result.endMs = performance.now();
      if (result.loop) throw new Error('输出死循环');
      result.ok = true;
    } catch (err) {
      if (!result.endMs) result.endMs = performance.now();
      const name = err && err.name;
      if (result.loop) { result.error = '输出死循环'; }
      else if (name === 'AbortError') { result.error = ctrl.signal.reason === 'stopped' ? '已停止' : '超时或已中止'; }
      else { result.error = (err && err.message) || String(err); }
      result.ok = false;
    } finally {
      clearTimeout(timer);
    }
    return finalize(result, promptText, cfg);
  }

  function countWindowTokens(r, start, end) {
    if (r.events && r.events.length) {
      let n = 0;
      for (const e of r.events) {
        if (e.t > start && e.t <= end) n += e.n;
      }
      return n;
    }
    const dur = r.endMs - r.firstMs;
    if (!(dur > 0)) return 0;
    const overlap = Math.max(0, Math.min(r.endMs, end) - Math.max(r.firstMs, start));
    return (r.outputTokens || 0) * overlap / dur;
  }

  function aggregateCell(requests, concurrency, contextTokens, networkLatencyMs) {
    const valid = requests.filter(r => r.ok && !r.loop);
    const starts = valid.map(r => r.startMs);
    const ends = valid.map(r => r.endMs);
    const firsts = valid.map(r => r.firstMs).filter(v => v > 0);
    const netMs = Math.max(0, Number(networkLatencyMs) || 0);
    const span = starts.length ? Math.max.apply(null, ends) - Math.min.apply(null, starts) : 0;
    const firstSpan = firsts.length && starts.length ? Math.max.apply(null, firsts) - Math.min.apply(null, starts) : 0;
    const decodeSpan = firsts.length && ends.length ? Math.max.apply(null, ends) - Math.min.apply(null, firsts) : 0;
    const outTokens = valid.reduce((s, r) => s + (r.outputTokens || 0), 0);
    const promptTokens = valid.reduce((s, r) => s + (r.promptTokens || 0), 0);
    const ttfts = valid.map(r => r.ttftMs).filter(v => v > 0);
    const itls = [];
    for (const r of valid) for (const v of r.itls) itls.push(v);
    const durations = valid.map(r => r.endMs - r.startMs);
    const streamTpsValues = valid.map(r => r.streamTps).filter(v => Number.isFinite(v));
    const itlMeans = valid.map(r => (r.itls && r.itls.length) ? mean(r.itls) : null)
      .filter(v => Number.isFinite(v));
    const itlAvgForTable = itlMeans.length ? mean(itlMeans) : mean(itls);

    // Prefill 用端到端首 token 跨度；Aggregate decode 用「等所有 prefill 完成后」的公共窗口。
    // 若所有请求都有服务端 prefill/decode timing（Ollama/llama.cpp），改用服务端时间。
    const serverPrefills = valid.map(r => r.serverPrefillMs).filter(v => Number.isFinite(v) && v > 0);
    const serverDecodes = valid.map(r => r.serverDecodeMs).filter(v => Number.isFinite(v) && v > 0);
    const useServerPrefill = valid.length > 0 && serverPrefills.length === valid.length;
    const useServerDecode = valid.length > 0 && serverDecodes.length === valid.length;
    const prefillMs = useServerPrefill ? Math.max.apply(null, serverPrefills) : Math.max(firstSpan, 1);

    // 与 benchmark_ds41_decode.py 的 summarize 一致：
    // decode 窗口从「最慢的首 token」开始，到「最早的结束」为止，先让所有 prefill 完成再采样。
    const commonStart = firsts.length ? Math.max.apply(null, firsts) : 0;
    const commonEnd = ends.length ? Math.min.apply(null, ends) : 0;
    const commonSpan = Math.max(commonEnd - commonStart, 0);
    let commonTokens = 0;
    if (commonSpan > 0) {
      for (const r of valid) commonTokens += countWindowTokens(r, commonStart, commonEnd);
    }
    const useCommon = commonSpan > 0 && commonTokens > 0;
    const clientDecodeMs = useCommon ? commonSpan : Math.max(decodeSpan, 1);
    const decodeMs = useServerDecode ? Math.max.apply(null, serverDecodes) : clientDecodeMs;
    const decodeTokens = useCommon ? commonTokens : outTokens;
    const totalSpanMs = Math.max(span, 1);

    const metrics = {
      count: requests.length, ok: valid.length,
      promptTokens: promptTokens, outputTokens: outTokens,
      ttftAvg: mean(ttfts), ttftP50: percentile(ttfts, 50), ttftP90: percentile(ttfts, 90), ttftP99: percentile(ttfts, 99),
      itlAvg: itlAvgForTable, itlPooledAvg: mean(itls), itlP50: percentile(itls, 50), itlP90: percentile(itls, 90), itlP99: percentile(itls, 99),
      itlCv: (function () { const m = mean(itls); if (!m) return null; const sd = Math.sqrt(itls.reduce((s, v) => s + (v - m) * (v - m), 0) / itls.length); return sd / m * 100; })(),
      streamTps: mean(streamTpsValues),
      wallTps: decodeMs > 0 ? decodeTokens / (decodeMs / 1000) : 0,
      decodeTokens: decodeTokens,
      e2eTps: totalSpanMs > 0 ? outTokens / (totalSpanMs / 1000) : 0,
      prefillTps: prefillMs > 0 ? promptTokens / (prefillMs / 1000) : 0,
      prefillTimeMs: prefillMs,
      decodeTimeMs: decodeMs,
      commonDecodeStartMs: commonStart,
      commonDecodeEndMs: commonEnd,
      commonDecodeSpanMs: commonSpan,
      networkLatencyMs: netMs,
      prefillSource: useServerPrefill ? 'server' : 'client',
      decodeSource: useServerDecode ? 'server' : 'client_common_window',
      effectiveConcurrency: span > 0 ? durations.reduce((a, b) => a + b, 0) / span : 0,
      spanMs: span, decodeSpanMs: decodeSpan, prefillSpanMs: firstSpan,
      successRate: requests.length ? valid.length / requests.length : 0
    };
    let status = 'ok';
    if (requests.some(r => r.loop)) status = 'loop';
    else if (valid.length === 0) status = 'error';
    else if (valid.length < requests.length) status = 'partial';
    return {
      concurrency: concurrency, contextTokens: contextTokens, requests: requests.map(r => ({
        ok: r.ok, loop: r.loop, error: r.error, startMs: r.startMs, firstMs: r.firstMs, endMs: r.endMs,
        ttftMs: r.ttftMs, decodeMs: r.decodeMs, promptTokens: r.promptTokens, outputTokens: r.outputTokens,
        promptTokenSource: r.promptTokenSource, outputTokenSource: r.outputTokenSource, streamTps: r.streamTps,
        serverPrefillMs: r.serverPrefillMs || 0, serverDecodeMs: r.serverDecodeMs || 0,
        itls: r.itls.slice(0, 4000), loopInfo: r.loopInfo || null, httpStatus: r.httpStatus
      })),
      metrics: metrics, status: status, ts: Date.now()
    };
  }

  global.Bench = {
    estimateTokens: estimateTokens, buildPrompt: buildPrompt, detectLoop: detectLoop,
    percentile: percentile, mean: mean, normalizeHost: normalizeHost, endpointUrl: endpointUrl,
    modelsUrl: modelsUrl, parseNumList: parseNumList, request: request, aggregateCell: aggregateCell,
    buildHeaders: buildHeaders, buildBody: buildBody, fetchChat: fetchChat, SENTENCES: SENTENCES
  };
})(window);
