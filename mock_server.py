#!/usr/bin/env python3
"""Mock OpenAI-compatible server for testing the bench page.

    python3 mock_server.py --port 18080
    # optional: MOCK_MAX_PARALLEL=4 to simulate a scheduler with 4 slots

It streams SSE tokens with a configurable time-to-first-token and per-token
delay, so the page can be exercised without a real GPU.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import random
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

VOCAB = [
    " the", " system", " latency", " throughput", " token", " batch", " cache", " queue",
    " scheduler", " prefill", " decode", " kernel", " memory", " bandwidth", " request",
    " stream", " response", " model", " context", " attention", " layer", " tensor",
    " pipeline", " parallel", " sequence", " budget", " window", " block", " page",
    " device", " cluster", " network", " client", " server", " metric", " sample",
]

PARALLEL = int(os.environ.get("MOCK_MAX_PARALLEL") or 0)
SEM = threading.BoundedSemaphore(PARALLEL) if PARALLEL > 0 else None


def pause(seconds):
    """Busy wait: this host rounds time.sleep(0.008) up to ~40ms."""
    deadline = time.perf_counter() + seconds
    while time.perf_counter() < deadline:
        pass


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "mock-llm/0.1"

    def setup(self):
        super().setup()
        try:
            self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass

    def log_message(self, fmt, *args):  # noqa: A003
        if os.environ.get("MOCK_VERBOSE"):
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

    def do_OPTIONS(self):  # noqa: N802
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):  # noqa: N802
        path = urlsplit(self.path).path
        if path in ("/v1/models", "/models"):
            self._json({"object": "list", "data": [
                {"id": "mock-llama-8b", "object": "model", "owned_by": "mock"},
                {"id": "mock-qwen-32b", "object": "model", "owned_by": "mock"},
            ]})
            return
        if path == "/metrics":
            text = (
                "# HELP vllm:num_requests_running running requests\n"
                "# TYPE vllm:num_requests_running gauge\n"
                "vllm:num_requests_running 0\n"
                "# HELP vllm:gpu_cache_usage_perc KV cache usage\n"
                "vllm:gpu_cache_usage_perc 0.0\n"
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(text)))
            self._cors()
            self.end_headers()
            self.wfile.write(text)
            return
        self._json({"error": "not found"}, 404)

    def do_POST(self):  # noqa: N802
        path = urlsplit(self.path).path
        if path not in ("/v1/chat/completions", "/chat/completions"):
            self._json({"error": "not found"}, 404)
            return
        length = int(self.headers.get("Content-Length") or 0)
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
        except Exception:  # noqa: BLE001
            self._json({"error": "bad json"}, 400)
            return

        messages = payload.get("messages") or []
        prompt_text = " ".join(str(m.get("content") or "") for m in messages)
        prompt_tokens = max(1, int(round(len(prompt_text) / 3.7)))
        max_tokens = int(payload.get("max_tokens") or payload.get("max_completion_tokens")
                         or (payload.get("options") or {}).get("num_predict") or 32)
        max_tokens = max(1, min(8192, max_tokens))
        stream = bool(payload.get("stream"))
        model = payload.get("model") or "mock-llama-8b"
        request_id = "chatcmpl-mock-%d" % int(time.time() * 1000)

        ttft = 0.05 + prompt_tokens * 0.00002 + random.uniform(0, 0.012)
        per_token = random.uniform(0.006, 0.010)

        if SEM is not None:
            SEM.acquire()
        try:
            pause(ttft)
            if not stream:
                self._respond_json(request_id, model, max_tokens, prompt_tokens, per_token)
                return
            self._respond_stream(request_id, model, max_tokens, prompt_tokens, per_token)
        finally:
            if SEM is not None:
                SEM.release()

    def _respond_json(self, request_id, model, n, prompt_tokens, per_token):
        time.sleep(per_token * n)
        text = "".join(random.choice(VOCAB) for _ in range(n)).strip()
        usage = {"prompt_tokens": prompt_tokens, "completion_tokens": n,
                 "total_tokens": prompt_tokens + n}
        self._json({
            "id": request_id, "object": "chat.completion", "created": int(time.time()),
            "model": model,
            "choices": [{"index": 0, "message": {"role": "assistant", "content": text},
                         "finish_reason": "length"}],
            "usage": usage,
        })

    def _respond_stream(self, request_id, model, n, prompt_tokens, per_token):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self._cors()
        self.end_headers()
        self.close_connection = True

        def send(obj):
            self.wfile.write(("data: " + json.dumps(obj, ensure_ascii=False) + "\n\n").encode("utf-8"))
            self.wfile.flush()

        send({"id": request_id, "object": "chat.completion.chunk", "created": int(time.time()),
              "model": model, "choices": [{"index": 0, "delta": {"role": "assistant"}, "finish_reason": None}]})
        # Emit small batches on a busy-wait clock: sleep() is too coarse here.
        batch = 4
        for start in range(0, n, batch):
            pause(0.032)
            for _ in range(min(batch, n - start)):
                send({"id": request_id, "object": "chat.completion.chunk", "created": int(time.time()),
                      "model": model,
                      "choices": [{"index": 0, "delta": {"content": random.choice(VOCAB)}, "finish_reason": None}]})
        send({"id": request_id, "object": "chat.completion.chunk", "created": int(time.time()),
              "model": model, "choices": [{"index": 0, "delta": {}, "finish_reason": "length"}],
              "usage": {"prompt_tokens": prompt_tokens, "completion_tokens": n,
                        "total_tokens": prompt_tokens + n}})
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18080)
    args = parser.parse_args()
    server = Server((args.host, args.port), Handler)
    print("mock LLM server on http://%s:%d (max parallel=%s)" % (args.host, args.port, PARALLEL or "unlimited"))
    server.serve_forever()


if __name__ == "__main__":
    main()
