#!/usr/bin/env python3
"""llm-bench-runner: local high-concurrency runner for the web matrix bench.

The browser is limited to ~6 HTTP/1.1 connections per origin. This runner does
the same matrix from Python threads, streams progress back over SSE, and serves
the static page so the browser page and API stay same-origin.

Usage:
    python3 runner.py --port 8787
Then open http://127.0.0.1:8787/ and choose "本地 Runner".
"""
from __future__ import annotations

import argparse
import json
import math
import os
import queue
import random
import re
import socket
import ssl
import threading
import time
import uuid
import zlib
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection, HTTPSConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit, parse_qs

APP_DIR = Path(__file__).resolve().parent
VERSION = "0.1.0"

SENTENCES = [
    "Distributed systems trade consistency for availability under network partitions.",
    "A scheduler must balance queue depth, KV cache pressure, and tail latency.",
    "Batching improves accelerator utilization but can inflate time to first token.",
    "Paged attention stores key and value blocks in non-contiguous memory pages.",
    "Continuous batching admits new requests as soon as a sequence slot frees up.",
    "Prefill is compute bound while decode is memory bandwidth bound on modern GPUs.",
    "Speculative decoding uses a draft model to propose several tokens per step.",
    "Quantization reduces weight precision and lowers memory bandwidth per token.",
    "Tensor parallelism splits attention heads and feed-forward layers across devices.",
    "Pipeline parallelism stages layers and streams micro-batches between devices.",
    "Prefix caching reuses computed KV blocks for prompts that share a prefix.",
    "Chunked prefill interleaves long prompt processing with ongoing decode steps.",
    "The tail of a latency distribution often hides scheduler stalls and preemption.",
    "Little law relates concurrency, throughput, and the average time in system.",
    "A token budget is a contract between the client and the serving engine.",
    "Monitoring queue length and cache occupancy reveals saturation before SLAs break.",
    "Eviction policies decide which KV blocks survive when memory becomes scarce.",
    "Structured output grammars constrain sampling to a valid token sequence.",
    "Tool calling turns a language model into a planner over external functions.",
    "Observability requires correlated traces across routers, engines, and clients.",
    "Network round trips dominate latency for remote and cross-region endpoints.",
    "Streaming responses expose inter-token latency that aggregate metrics hide.",
    "Warmup requests populate kernel autotuning caches and stabilize measurement.",
    "Concurrency sweeps distinguish capacity limits from per-request speed.",
    "Context sweeps show how attention cost grows with sequence length.",
    "A benchmark must report failures instead of silently converting them to zeros.",
    "Client side timing includes the network path that server metrics cannot see.",
    "Repetition loops can produce impressive but meaningless token throughput.",
    "Deterministic prompts make runs comparable but risk prefix cache hits.",
    "A unique nonce at the start of each prompt prevents accidental cache reuse.",
    "Throughput and latency form a Pareto frontier that operators navigate daily.",
    "Capacity planning needs both steady state saturation and burst behavior.",
    "Graceful draining avoids losing in-flight requests during a deployment.",
    "Autoscaling signals should reflect queue time, not only GPU utilization.",
    "Model quality evaluations are separate from serving performance evaluations.",
    "A single number cannot describe an inference service, a matrix can.",
]

CJK_RE = re.compile(r"[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]")


def estimate_tokens(text: str) -> int:
    if not text:
        return 0
    cjk = len(CJK_RE.findall(text))
    return cjk + int(math.ceil((len(text) - cjk) / 4.0))


def mean(values):
    if not values:
        return None
    return sum(values) / float(len(values))


def percentile(values, p):
    if not values:
        return None
    arr = sorted(values)
    if len(arr) == 1:
        return float(arr[0])
    k = (len(arr) - 1) * p / 100.0
    lo = int(math.floor(k))
    hi = int(math.ceil(k))
    if lo == hi:
        return float(arr[lo])
    return arr[lo] + (k - lo) * (arr[hi] - arr[lo])


def detect_loop(text: str):
    if not text or len(text) < 512:
        return None
    tail = text[-4096:]
    for period in range(1, 65):
        if len(tail) < period * 8:
            continue
        block = tail[-period:]
        reps = 0
        end = len(tail)
        while end - period >= 0:
            if tail[end - period:end] == block:
                reps += 1
                end -= period
            else:
                break
        if reps >= 8 and reps * period >= 512:
            return {"period": period, "reps": reps}
    return None


def normalize_host(value: str) -> str:
    s = (value or "").strip()
    if not s:
        raise ValueError("服务器地址不能为空")
    if not re.match(r"^https?://", s, re.I):
        s = "http://" + s
    return s.rstrip("/")


def build_url(host: str, path: str) -> str:
    h = normalize_host(host)
    p = (path or "").strip()
    parts = urlsplit(h)
    if parts.path and parts.path != "/" and re.search(r"completions|chat|generate", parts.path, re.I):
        return h
    if p:
        if not p.startswith("/"):
            p = "/" + p
        return h + p
    return h


def count_window_tokens(row, start, end):
    events = row.get("events") or []
    if events:
        return sum(float(n) for t, n in events if start < t <= end)
    dur = float(row.get("endMs") or 0) - float(row.get("firstMs") or 0)
    if dur <= 0:
        return 0.0
    overlap = max(0.0, min(float(row["endMs"]), end) - max(float(row["firstMs"]), start))
    return float(row.get("outputTokens") or 0) * overlap / dur


class Aggregation:
    @staticmethod
    def cell(requests, concurrency, context_tokens, network_latency_ms=0.0):
        valid = [r for r in requests if r.get("ok") and not r.get("loop")]
        starts = [r["startMs"] for r in valid]
        ends = [r["endMs"] for r in valid]
        firsts = [r["firstMs"] for r in valid if r.get("firstMs")]
        net_ms = max(0.0, float(network_latency_ms or 0.0))
        span = (max(ends) - min(starts)) if starts else 0.0
        first_span = (max(firsts) - min(starts)) if firsts and starts else 0.0
        decode_span = (max(ends) - min(firsts)) if firsts and ends else 0.0
        out_tokens = sum(r.get("outputTokens") or 0 for r in valid)
        prompt_tokens = sum(r.get("promptTokens") or 0 for r in valid)
        ttfts = [r["ttftMs"] for r in valid if r.get("ttftMs")]
        itls = []
        for r in valid:
            itls.extend(r.get("itls") or [])
        durations = [r["endMs"] - r["startMs"] for r in valid]
        stream_tps_values = [r["streamTps"] for r in valid if r.get("streamTps") is not None]
        m_itl = mean(itls)
        itl_means = [mean(r.get("itls") or []) for r in valid if r.get("itls")]
        itl_means = [v for v in itl_means if v is not None]
        itl_avg_table = mean(itl_means) if itl_means else m_itl
        itl_cv = None
        if m_itl:
            sd = math.sqrt(sum((v - m_itl) ** 2 for v in itls) / len(itls))
            itl_cv = sd / m_itl * 100.0

        server_prefills = [r["serverPrefillMs"] for r in valid
                           if r.get("serverPrefillMs") and r["serverPrefillMs"] > 0]
        server_decodes = [r["serverDecodeMs"] for r in valid
                          if r.get("serverDecodeMs") and r["serverDecodeMs"] > 0]
        use_server_prefill = bool(valid) and len(server_prefills) == len(valid)
        use_server_decode = bool(valid) and len(server_decodes) == len(valid)
        prefill_ms = max(server_prefills) if use_server_prefill else max(first_span, 1.0)

        # 与 benchmark_ds41_decode.py 的 summarize 一致：等所有 prefill 完成后，
        # 从 max(首 token) 到 min(结束) 的公共窗口开始采样。
        common_start = max(firsts) if firsts else 0.0
        common_end = min(ends) if ends else 0.0
        common_span = max(common_end - common_start, 0.0)
        common_tokens = 0.0
        if common_span > 0:
            common_tokens = sum(count_window_tokens(r, common_start, common_end) for r in valid)
        use_common = common_span > 0 and common_tokens > 0
        decode_ms = (max(server_decodes) if use_server_decode
                     else (common_span if use_common else max(decode_span, 1.0)))
        decode_tokens = common_tokens if use_common else out_tokens
        total_span_ms = max(span, 1.0)
        metrics = {
            "count": len(requests),
            "ok": len(valid),
            "promptTokens": prompt_tokens,
            "outputTokens": out_tokens,
            "ttftAvg": mean(ttfts),
            "ttftP50": percentile(ttfts, 50),
            "ttftP90": percentile(ttfts, 90),
            "ttftP99": percentile(ttfts, 99),
            "itlAvg": itl_avg_table,
            "itlPooledAvg": m_itl,
            "itlP50": percentile(itls, 50),
            "itlP90": percentile(itls, 90),
            "itlP99": percentile(itls, 99),
            "itlCv": itl_cv,
            "streamTps": mean(stream_tps_values),
            "wallTps": (decode_tokens / (decode_ms / 1000.0)) if decode_ms > 0 else 0.0,
            "decodeTokens": decode_tokens,
            "e2eTps": (out_tokens / (total_span_ms / 1000.0)) if total_span_ms > 0 else 0.0,
            "prefillTps": (prompt_tokens / (prefill_ms / 1000.0)) if prefill_ms > 0 else 0.0,
            "prefillTimeMs": prefill_ms,
            "decodeTimeMs": decode_ms,
            "commonDecodeStartMs": common_start,
            "commonDecodeEndMs": common_end,
            "commonDecodeSpanMs": common_span,
            "networkLatencyMs": net_ms,
            "prefillSource": "server" if use_server_prefill else "client",
            "decodeSource": "server" if use_server_decode else "client_common_window",
            "effectiveConcurrency": (sum(durations) / span) if span > 0 else 0.0,
            "spanMs": span,
            "decodeSpanMs": decode_span,
            "prefillSpanMs": first_span,
            "successRate": (len(valid) / len(requests)) if requests else 0.0,
        }
        if any(r.get("loop") for r in requests):
            status = "loop"
        elif not valid:
            status = "error"
        elif len(valid) < len(requests):
            status = "partial"
        else:
            status = "ok"
        clean_requests = [{k: v for k, v in r.items() if k != "events"} for r in requests]
        return {
            "concurrency": concurrency,
            "contextTokens": context_tokens,
            "requests": clean_requests,
            "metrics": metrics,
            "status": status,
            "ts": int(time.time() * 1000),
        }


class BenchRun:
    def __init__(self, cfg, run_id):
        self.cfg = cfg
        self.run_id = run_id
        self.q = queue.Queue()
        self.cancel = threading.Event()
        self.finished = threading.Event()
        self.done = 0
        self.chars_per_token = 4.0
        self.url = build_url(cfg["host"], cfg.get("path") or "/v1/chat/completions")
        parts = urlsplit(self.url)
        self.scheme = parts.scheme
        self.hostname = parts.hostname
        self.port = parts.port or (443 if parts.scheme == "https" else 80)
        self.path_q = parts.path + (("?" + parts.query) if parts.query else "")
        self.concurrency = cfg["concurrency"]
        self.contexts = cfg["contexts"]
        self.repeats = int(cfg.get("repeats") or 1)
        self.total = len(self.concurrency) * len(self.contexts) * self.repeats
        self.timeout = max(5, int(cfg.get("timeoutSec") or 600))
        self.network_latency_ms = 0.0

    # ---------- prompt ----------
    def _filler(self, chars, seed):
        if chars <= 0:
            return ""
        rnd = random.Random(seed)
        parts = []
        total = 0
        while total < chars + 80:
            s = rnd.choice(SENTENCES) + " "
            parts.append(s)
            total += len(s)
        return "".join(parts)[:chars]

    def prompt(self, target_tokens, seed):
        instruction = (
            "You are participating in an inference benchmark. Continue writing a detailed, "
            "coherent technical article about distributed systems. Do not stop early and do not repeat yourself."
        )
        nonce = "[bench %s] " % seed
        target_chars = max(0, int(round(target_tokens * self.chars_per_token)))
        fill = max(0, target_chars - len(instruction) - len(nonce))
        return nonce + instruction + "\n\n" + self._filler(fill, zlib.crc32(seed.encode("utf-8")))

    # ---------- http ----------
    def _body(self, prompt_text, max_tokens, stream):
        is_ollama = "/api/chat" in self.url
        messages = [{"role": "user", "content": prompt_text}]
        if is_ollama:
            return {
                "model": self.cfg["model"],
                "messages": messages,
                "stream": bool(stream),
                "options": {"temperature": 0, "num_predict": int(max_tokens)},
            }
        body = {
            "model": self.cfg["model"],
            "messages": messages,
            "temperature": 0,
            "max_tokens": int(max_tokens),
            "stream": bool(stream),
        }
        if stream:
            body["stream_options"] = {"include_usage": True}
        if self.cfg.get("ignoreEos"):
            body["ignore_eos"] = True
        body["return_token_ids"] = True
        return body

    def _headers(self):
        headers = {"Content-Type": "application/json", "Accept": "text/event-stream, application/json"}
        key = self.cfg.get("apiKey") or ""
        if key:
            headers["Authorization"] = "Bearer " + key
        return headers

    def _models_url(self):
        parts = urlsplit(self.url)
        p = parts.path
        if "/api/chat" in p:
            p = "/api/tags"
        else:
            p = re.sub(r"/chat/completions.*$", "", p)
            p = re.sub(r"/completions.*$", "", p)
            if p and not p.endswith("/v1") and "/v1" in p:
                p = p[:p.index("/v1") + 3]
            p = (p or "/v1") + "/models"
        return parts.scheme + "://" + parts.netloc + p

    def _measure_network_latency(self):
        """GET /v1/models 3 次，去掉最小/最大后取均值；与 llm_test_backend.py 一致。"""
        url = self._models_url()
        parts = urlsplit(url)
        samples = []
        for _ in range(3):
            conn = None
            try:
                if parts.scheme == "https":
                    conn = HTTPSConnection(parts.hostname, parts.port or 443, timeout=8,
                                           context=ssl.create_default_context())
                else:
                    conn = HTTPConnection(parts.hostname, parts.port or 80, timeout=8)
                headers = self._headers()
                headers.pop("Content-Type", None)
                t0 = time.perf_counter()
                conn.request("GET", parts.path, headers=headers)
                resp = conn.getresponse()
                resp.read()
                if resp.status == 200:
                    samples.append((time.perf_counter() - t0) * 1000.0)
            except Exception:  # noqa: BLE001
                pass
            finally:
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:
                        pass
        if not samples:
            return 0.0
        if len(samples) >= 3:
            samples = sorted(samples)[1:-1]
        return sum(samples) / len(samples)

    def _chat(self, prompt_text, max_tokens, stream=True, timeout=None, loop_guard=None):
        result = {
            "ok": False, "loop": False, "error": "", "content": "", "reasoning": "",
            "startMs": 0.0, "firstMs": 0.0, "endMs": 0.0, "ttftMs": 0.0, "decodeMs": 0.0,
            "promptTokens": 0, "outputTokens": 0, "itls": [], "usage": None,
            "promptTokenSource": "estimate", "outputTokenSource": "estimate",
            "streamTps": 0.0, "httpStatus": 0, "loopInfo": None,
            "serverPrefillMs": 0.0, "serverDecodeMs": 0.0, "events": [],
        }
        if loop_guard is None:
            loop_guard = bool(self.cfg.get("loopGuard", True))
        start = time.perf_counter() * 1000.0
        result["startMs"] = start
        conn = None
        last_arrival = 0.0
        checked_len = 0
        try:
            if self.scheme == "https":
                conn = HTTPSConnection(self.hostname, self.port, timeout=timeout or self.timeout,
                                       context=ssl.create_default_context())
            else:
                conn = HTTPConnection(self.hostname, self.port, timeout=timeout or self.timeout)
            try:
                conn.connect()
                conn.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except OSError:
                pass
            body = json.dumps(self._body(prompt_text, max_tokens, stream), ensure_ascii=False).encode("utf-8")
            conn.request("POST", self.path_q, body, self._headers())
            resp = conn.getresponse()
            result["httpStatus"] = resp.status
            if resp.status != 200:
                text = resp.read(4000).decode("utf-8", "replace")
                raise RuntimeError("HTTP %d: %s" % (resp.status, text[:300]))

            if stream:
                for raw in resp:
                    if self.cancel.is_set():
                        raise RuntimeError("cancelled")
                    line = raw.decode("utf-8", "replace").strip()
                    if not line:
                        continue
                    if line.startswith("data:"):
                        line = line[5:].strip()
                    if not line:
                        continue
                    if line == "[DONE]":
                        break
                    if not line.startswith("{"):
                        continue
                    try:
                        data = json.loads(line)
                    except ValueError:
                        continue
                    if data.get("error"):
                        err = data["error"]
                        raise RuntimeError(err.get("message") if isinstance(err, dict) else str(err))
                    self._apply_usage(result, data)
                    choices = data.get("choices") or []
                    first = choices[0] if choices else {}
                    delta = first.get("delta") or first.get("message") or data.get("message") or {}
                    content = delta.get("content") or ""
                    reasoning = delta.get("reasoning_content") or delta.get("reasoning") or ""
                    token_ids = first.get("token_ids") or delta.get("token_ids") or []
                    if content or reasoning or token_ids:
                        now = time.perf_counter() * 1000.0
                        if not result["firstMs"]:
                            result["firstMs"] = now
                            result["ttftMs"] = now - start
                        elif last_arrival:
                            result["itls"].append(now - last_arrival)
                        last_arrival = now
                        result["content"] += content
                        result["reasoning"] += reasoning
                        result["events"].append([now, len(token_ids) if token_ids else 1])
                        if loop_guard and len(result["content"]) + len(result["reasoning"]) - checked_len > 512:
                            checked_len = len(result["content"]) + len(result["reasoning"])
                            found = detect_loop(result["content"] + "\n" + result["reasoning"])
                            if found:
                                result["loop"] = True
                                result["loopInfo"] = found
                                raise RuntimeError("loop detected (period=%d, reps=%d)" % (found["period"], found["reps"]))
                    if data.get("done") is True:
                        break
            else:
                data = json.loads(resp.read().decode("utf-8", "replace"))
                if data.get("error"):
                    raise RuntimeError(str(data["error"]))
                self._apply_usage(result, data)
                choices = data.get("choices") or []
                msg = (choices[0].get("message") if choices else None) or data.get("message") or {}
                result["content"] = msg.get("content") or data.get("response") or ""
                result["reasoning"] = msg.get("reasoning_content") or msg.get("reasoning") or ""
                result["endMs"] = time.perf_counter() * 1000.0
                result["firstMs"] = result["endMs"]
                result["ttftMs"] = result["endMs"] - start

            if not result["endMs"]:
                result["endMs"] = time.perf_counter() * 1000.0
            if result["loop"]:
                raise RuntimeError("loop detected")
            result["ok"] = True
        except Exception as exc:  # noqa: BLE001
            if not result["endMs"]:
                result["endMs"] = time.perf_counter() * 1000.0
            result["ok"] = False
            result["error"] = str(exc)
            if result["loop"]:
                result["error"] = "输出死循环"
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
        return self._finalize(result, prompt_text)

    def _apply_usage(self, result, data):
        if isinstance(data.get("usage"), dict):
            result["usage"] = data["usage"]
        if data.get("prompt_eval_count") is not None:
            result.setdefault("usage", {})
            if result["usage"] is None:
                result["usage"] = {}
            result["usage"]["prompt_tokens"] = data["prompt_eval_count"]
        if data.get("eval_count") is not None:
            if result["usage"] is None:
                result["usage"] = {}
            result["usage"]["completion_tokens"] = data["eval_count"]
        if data.get("prompt_eval_duration") is not None:
            result["serverPrefillMs"] = float(data["prompt_eval_duration"]) / 1e6
        if data.get("eval_duration") is not None:
            result["serverDecodeMs"] = float(data["eval_duration"]) / 1e6

    def _finalize(self, result, prompt_text):
        usage = result.get("usage") or {}
        if usage.get("prompt_tokens") is not None:
            result["promptTokens"] = int(usage["prompt_tokens"])
            result["promptTokenSource"] = "usage"
        else:
            result["promptTokens"] = estimate_tokens(prompt_text)
        if usage.get("completion_tokens") is not None:
            result["outputTokens"] = int(usage["completion_tokens"])
            result["outputTokenSource"] = "usage"
        else:
            result["outputTokens"] = estimate_tokens(result["content"] + result["reasoning"])
        if result["firstMs"]:
            result["decodeMs"] = max(result["endMs"] - result["firstMs"], 1.0)
        else:
            result["firstMs"] = result["endMs"]
            result["ttftMs"] = result["endMs"] - result["startMs"]
        event_sum = sum(n for _, n in result["events"])
        if result["outputTokens"] > 0 and event_sum > 0 and abs(event_sum - result["outputTokens"]) > 0.01:
            scale = result["outputTokens"] / event_sum
            result["events"] = [[t, n * scale] for t, n in result["events"]]
        if not result["events"] and result["outputTokens"] > 0:
            result["events"] = [[result["firstMs"] or result["endMs"], float(result["outputTokens"])]]
        result["streamTps"] = (max(result["outputTokens"] - 1, 0) / (result["decodeMs"] / 1000.0)
                               if result["decodeMs"] > 0 else 0.0)
        result["itls"] = result["itls"][:4000]
        return result

    # ---------- calibration / warmup ----------
    def _log(self, message, level="info"):
        self.q.put({"type": "log", "message": message, "level": level})

    def _calibrate(self):
        probe = self.prompt(512, "calib-" + uuid.uuid4().hex[:8])
        self._log("校准提示词 token 比例…", "info")
        r = self._chat(probe, 1, stream=False, timeout=90)
        if r["ok"] and r["promptTokenSource"] == "usage" and r["promptTokens"] > 0:
            ratio = len(probe) / float(r["promptTokens"])
            if 1 < ratio < 12:
                self.chars_per_token = ratio
                self._log("校准完成：1 token ≈ %.2f 字符" % ratio, "ok")
                return
        self._log("校准未拿到 usage.prompt_tokens，使用 4 字符/token 估算", "warn")

    def _warmup(self):
        self._log("预热中…", "info")
        prompt = self.prompt(256, "warm-" + uuid.uuid4().hex[:8])
        r = self._chat(prompt, 16, stream=True, timeout=self.timeout)
        if r["ok"]:
            self._log("预热完成 · TTFT %.0fms" % r["ttftMs"], "ok")
        else:
            self._log("预热失败（继续测试）：%s" % r["error"], "warn")

    # ---------- matrix ----------
    def _cell(self, concurrency, context_tokens, rep):
        prompts = []
        for i in range(concurrency):
            seed = "%s-%s-%s-%s-%s-%s" % (self.run_id, context_tokens, concurrency, rep, i,
                                          uuid.uuid4().hex[:6])
            prompts.append(self.prompt(context_tokens, seed))
        output_tokens = int(self.cfg.get("outputTokens") or 256)
        with ThreadPoolExecutor(max_workers=concurrency) as pool:
            futures = [pool.submit(self._chat, p, output_tokens, True, self.timeout) for p in prompts]
            requests = [f.result() for f in futures]
        return Aggregation.cell(requests, concurrency, context_tokens, self.network_latency_ms)

    def run(self):
        try:
            self._log("Runner 开始：%s · 模型 %s" % (self.url, self.cfg.get("model")), "info")
            self._log("Aggregate decode 使用公共窗口：等本格所有请求出首 token 后再采样", "info")
            self.network_latency_ms = self._measure_network_latency()
            if self.network_latency_ms > 0:
                self._log("网络延迟（/models 探针）：%.2f ms（仅记录）" % self.network_latency_ms, "info")
            else:
                self._log("网络延迟探针为 0（/models 不可达）", "warn")
            if self.cfg.get("calibrate"):
                self._calibrate()
            if self.cfg.get("warmup"):
                self._warmup()
            for ctx in self.contexts:
                for conc in self.concurrency:
                    for rep in range(self.repeats):
                        if self.cancel.is_set():
                            return
                        self._log("▶ %dC × %d 开始…" % (conc, ctx), "info")
                        cell = self._cell(conc, ctx, rep)
                        cell["repeat"] = rep
                        self.done += 1
                        if self.cancel.is_set():
                            cell["cancelled"] = True
                            cell["status"] = "cancelled"
                        self.q.put({"type": "cell", "cell": cell, "done": self.done, "total": self.total})
                        if self.cancel.is_set():
                            return
                        cooldown = max(0, int(self.cfg.get("cooldownMs") or 0))
                        if cooldown:
                            deadline = time.time() + cooldown / 1000.0
                            while time.time() < deadline:
                                if self.cancel.wait(0.1):
                                    return
            self._log("Runner 完成：%d/%d 格" % (self.done, self.total), "ok")
        except Exception as exc:  # noqa: BLE001
            self.q.put({"type": "error", "message": str(exc)})
        finally:
            self.finished.set()
            self.q.put(None)


RUNS = {}
RUNS_LOCK = threading.Lock()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "llm-bench-runner/" + VERSION

    def log_message(self, fmt, *args):  # noqa: A003
        if os.environ.get("RUNNER_VERBOSE"):
            super().log_message(fmt, *args)

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")

    def _json(self, obj, status=200):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self._cors()
        self.end_headers()
        self.wfile.write(data)

    def _read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > 2 * 1024 * 1024:
            raise ValueError("invalid body")
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def do_OPTIONS(self):  # noqa: N802
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):  # noqa: N802
        parsed = urlsplit(self.path)
        path = parsed.path
        if path == "/api/health":
            self._json({"ok": True, "version": VERSION})
            return
        if path == "/api/events":
            qs = parse_qs(parsed.query)
            run_id = (qs.get("runId") or [""])[0]
            with RUNS_LOCK:
                run = RUNS.get(run_id)
            if not run:
                self._json({"error": "run not found"}, 404)
                return
            self._stream(run)
            return
        self._static(path)

    def do_POST(self):  # noqa: N802
        parsed = urlsplit(self.path)
        try:
            payload = self._read_json()
        except Exception as exc:  # noqa: BLE001
            self._json({"error": str(exc)}, 400)
            return
        if parsed.path == "/api/run":
            try:
                cfg = self._validate(payload)
            except Exception as exc:  # noqa: BLE001
                self._json({"error": str(exc)}, 400)
                return
            run_id = uuid.uuid4().hex[:12]
            run = BenchRun(cfg, run_id)
            with RUNS_LOCK:
                RUNS[run_id] = run
                if len(RUNS) > 32:
                    for key in list(RUNS.keys())[:8]:
                        RUNS.pop(key, None)
            thread = threading.Thread(target=run.run, name="run-" + run_id, daemon=True)
            thread.start()
            self._json({"runId": run_id, "total": run.total})
            return
        if parsed.path == "/api/cancel":
            run_id = payload.get("runId") or ""
            with RUNS_LOCK:
                run = RUNS.get(run_id)
            if not run:
                self._json({"error": "run not found"}, 404)
                return
            run.cancel.set()
            self._json({"ok": True})
            return
        self._json({"error": "not found"}, 404)

    def _validate(self, payload):
        required = ["host", "model", "concurrency", "contexts"]
        for key in required:
            if key not in payload:
                raise ValueError("缺少字段 " + key)
        conc = [int(v) for v in payload["concurrency"]]
        ctxs = [int(v) for v in payload["contexts"]]
        if not conc or not ctxs:
            raise ValueError("矩阵为空")
        if min(conc) < 1 or max(conc) > 512:
            raise ValueError("并发需在 1~512")
        if min(ctxs) < 0 or max(ctxs) > 1048576:
            raise ValueError("上下文越界")
        cfg = dict(payload)
        cfg["concurrency"] = conc
        cfg["contexts"] = ctxs
        cfg["outputTokens"] = max(1, min(32768, int(payload.get("outputTokens") or 256)))
        cfg["repeats"] = max(1, min(10, int(payload.get("repeats") or 1)))
        cfg["timeoutSec"] = max(5, min(3600, int(payload.get("timeoutSec") or 600)))
        return cfg

    def _stream(self, run):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.send_header("X-Accel-Buffering", "no")
        self._cors()
        self.end_headers()
        self.close_connection = True
        try:
            while True:
                try:
                    item = run.q.get(timeout=10)
                except queue.Empty:
                    if run.finished.is_set() and run.q.empty():
                        break
                    self.wfile.write(b": ping\n\n")
                    self.wfile.flush()
                    continue
                if item is None:
                    break
                data = json.dumps(item, ensure_ascii=False)
                self.wfile.write(("event: %s\ndata: %s\n\n" % (item.get("type", "message"), data)).encode("utf-8"))
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _static(self, path):
        rel = "index.html" if path in ("/", "") else path.lstrip("/")
        target = (APP_DIR / rel).resolve()
        try:
            target.relative_to(APP_DIR)
        except ValueError:
            self._json({"error": "forbidden"}, 403)
            return
        if not target.is_file():
            self._json({"error": "not found"}, 404)
            return
        ctype = {
            ".html": "text/html; charset=utf-8",
            ".js": "application/javascript; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".json": "application/json; charset=utf-8",
            ".svg": "image/svg+xml",
            ".png": "image/png",
        }.get(target.suffix, "application/octet-stream")
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self._cors()
        self.end_headers()
        self.wfile.write(data)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    parser = argparse.ArgumentParser(description="Local high-concurrency runner for the LLM matrix bench")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18787)
    args = parser.parse_args()
    server = Server((args.host, args.port), Handler)
    print("llm-bench-runner v%s listening on http://%s:%d" % (VERSION, args.host, args.port))
    print("Open the page, select 本地 Runner, keep Runner 地址 = http://%s:%d" % (args.host, args.port))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
