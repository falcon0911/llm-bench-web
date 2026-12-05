/* 页面内置默认基准。改这里即可让页面默认加载某套参数。
 * 注意：这是“按请求计数”的客户端矩阵，不等价于 llm_decode_bench.py 的 --duration 30
 * 稳态窗口（后者依赖服务端 /metrics 与动态 warmup）。 */
window.BENCH_DEFAULTS = {
  host: "http://127.0.0.1:8000",
  path: "/v1/chat/completions",
  model: "DeepSeek-V4.1-Flash",
  concurrency: "1,2,4,8,16,32",
  contexts: "0,16k,32k,64k,128k",
  maxTokens: 1024,
  repeats: 1,
  timeout: 1200,
  cooldown: 1000,
  mode: "runner"
};
