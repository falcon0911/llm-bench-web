# LLM 推理矩阵压测台（前端直测版）

浏览器打开就能测的推理性能压测台：填 **Base URL + 模型名**，跑「并发 × 上下文」矩阵，出 TTFT / ITL / 单流 tok/s / Aggregate decode / 有效并发曲线。

零依赖、零构建、单页静态部署；需要高并发时再起一个本地 Python Runner（同样零第三方依赖）。

## 上游与致谢

本项目不是任何上游项目的 fork，代码为独立实现；以下项目的**指标口径、矩阵设计或产品形态**影响了本工具：

| 上游 | 作者 / 组织 | License | 参考内容 |
|---|---|---|---|
| [NVIDIA/hyperflare-inference](https://github.com/NVIDIA/hyperflare-inference) 的 `benchmark_prefill.py`、`benchmark_ds41_decode.py` | NVIDIA Corporation | Apache-2.0 | Aggregate decode 公共解码窗口（max 首 token → min 结束，窗口内 token 计数）、Prefill 端到端采样 |
| [local-inference-lab/llm-inference-bench](https://github.com/local-inference-lab/llm-inference-bench) | local-inference-lab | 仓库未声明（以原仓库为准） | 并发 × 上下文矩阵、TTFT/ITL、有效并发方法论 |
| [gengchaogit/llm_speedtest](https://github.com/gengchaogit/llm_speedtest) | gengchaogit；原作者：纸鸢随风（B站）、DeepSeek-R1-0528 | MIT | 浏览器直测产品形态、token 校准、历史与导出 |

更正式的第三方声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。如果以后直接复用上游代码，会保留文件头的 SPDX 标识，并在 `THIRD_PARTY_NOTICES.md` 中附上完整许可证文本；当前是实现层面的参考，没有直接复制代码。

## 功能

- **两种数据源**：浏览器直连（GitHub Pages 可跑）／ 本地 Runner（突破浏览器约 6 个连接的限制，支持 50+ 并发）
- **矩阵**：任意并发梯度 × 任意上下文长度 × 输出 token 数 × 每格重复次数
- **指标**：TTFT（P50/P90/P99）、ITL（P50/P90/P99、CV）、单流 decode、Aggregate decode（公共窗口）、E2E 吞吐、有效并发 (X/Y)*
- **提示词 token 校准**：用服务端返回的 usage.prompt_tokens 反推字符/token 比例；每条提示词带唯一 nonce，避免前缀缓存命中
- **死循环熔断**：末尾周期性重复检测，命中即中止并标记失败
- **矩阵总览**：行 = 上下文，列 = Prefill(C1) + C1…Cn；32 列自动紧凑，一屏放下不横向拖动；点格看详情
- **连接记忆**：勾选后把 host/path/API Key/model/Runner 地址存本机 localStorage，下次打开直接测；一键清除
- **结果**：5 张曲线、明细表、逐请求详情、CSV/JSON 导出、Markdown 复制、localStorage 历史（最多 8 条）
- **兼容**：OpenAI 兼容接口（vLLM / SGLang / llama.cpp server / LM Studio 等）与 Ollama /api/chat

## 界面

![矩阵总览](screenshots/matrix.png)

![32 并发紧凑矩阵（无横向滚动）](screenshots/matrix-32.png)

![矩阵曲线](screenshots/charts.png)

![测试格详情](screenshots/detail.png)

## 快速开始

### 1. 纯前端（零安装）

```bash
cd llm-bench-web
python3 -m http.server 8080
# 浏览器打开 http://127.0.0.1:8080/
```

填服务器地址（如 http://192.168.31.10:8000）、接口路径（默认 /v1/chat/completions）、模型名，先「测试连接」，再「开始矩阵压测」。

> 页面直接用 fetch 请求推理服务，所以服务端必须允许该页面来源跨域；否则用 Runner 模式，或把页面和接口放同源。

### 2. 本地 Runner（高并发 / 免 CORS）

```bash
python3 runner.py --port 18787
# 浏览器打开 http://127.0.0.1:18787/
# 运行模式选「本地 Runner」，Runner 地址保持 http://127.0.0.1:18787
```

Runner 用 Python 线程池发请求，把每个测试格的结果通过 SSE 推回页面；页面只负责展示与汇总。

### 3. 本地假服务（验证页面，不需要 GPU）

```bash
python3 mock_server.py --port 18080
# 页面里填 http://127.0.0.1:18080，模型 mock-llama-8b
# 想让有效并发露馅：MOCK_MAX_PARALLEL=4 python3 mock_server.py --port 18080
```

## 把某个基准设为默认

内置默认在 assets/defaults.js，页面加载时自动填入（URL 参数仍然优先）。当前默认对应：

```
llm_decode_bench.py --port 8000 --api-key *** \
  --model DeepSeek-V4.1-Flash \
  --concurrency 1,2,4,8,16,32 --contexts 0,16k,32k,64k,128k \
  --duration 30 --max-tokens 1024
```

本机地址和 API Key 在页面里填（Key 只存内存）。想固定 host，可把 `?host=http://10.0.0.105:8000&model=DeepSeek-V4.1-Flash` 加到书签；不要把 Key 写进 URL 或仓库。

**能对齐**：并发、上下文（支持 16k/128k 写法）、输出 tokens、模型、Runner 模式。
**不能直接对齐**：--duration 30。原脚本是固定 30s 稳态窗口 + 动态 warmup + 服务端 /metrics 计数；本页按“每格按请求数跑、每次最多 1024 tokens”计时，属于客户端口径。要严格复现 30s 窗口，需要给 Runner 加 sustained 模式，或直接用原脚本跑、只把 JSON 拿来展示。

## 指标口径

设并发组内第 i 个请求：发出时刻 t_start,i、首个有效 token 时刻 t_first,i、结束时刻 t_end,i。

| 指标 | 公式 / 说明 |
|---|---|
| TTFT | t_first,i − t_start,i；表格显示平均值，同时保留 P50/P90/P99 |
| ITL | 相邻流式 chunk 到达间隔；表格显示平均值，同时保留 P50/P90/P99 |
| 网络延迟 | GET /v1/models 探测 3 次，去掉极值后取均值（只记录，不参与 prefill 扣减） |
| 单流 tok/s | (completion_tokens − 1) / max(t_end,i − t_first,i, 1ms) |
| Aggregate decode | 公共窗口内 token / max(min(t_end) − max(t_first), 1ms)；窗口从「所有请求都出首 token」开始，**不做单流相加** |
| E2E 吞吐 | Σ completion_tokens / max(max(t_end) − min(t_start), 1ms) |
| Prefill 吞吐 | Σ prompt_tokens / max(max(t_first) − min(t_start), 1ms) |
| 有效并发 | Σ(t_end,i − t_start,i) / (max(t_end) − min(t_start))；低于配置并发 80% 时标 (X/Y)* |

token 数优先取服务端 usage（流式需服务端支持 stream_options.include_usage）；拿不到时按字符估算，并在明细里标 ≈。

表格口径对齐本地 `千问4-35B-A3B-FP8-flare/06-benchmark/benchmark_prefill.py` 与 `benchmark_ds41_decode.py`：TTFT / ITL 显示平均值（P50/P90/P99 仍保留；ITL 平均 = 各请求 ITL 均值的平均）；Prefill = prompt tokens / 首 token 端到端时间；Aggregate decode 使用公共解码窗口（等所有 prefill 完成后再采样，max(首 token) → min(结束)），避免高并发长上下文时把别人的 prefill 算进解码时间；单流 = (tokens−1) / decode；Ollama/llama.cpp 有服务端 timing 时优先用服务端时间。

## 部署到 GitHub Pages

1. 新建仓库，把本目录 push 到 main（index.html 在根目录）。
2. 仓库 **Settings → Pages → Build and deployment**：Source 选 Deploy from a branch，Branch 选 main / (root)，保存。
3. 等 1 分钟，访问 https://<用户名>.github.io/<仓库名>/。
4. 自定义域名：**Settings → Pages → Custom domain** 填域名，然后到 DNS 商加记录：
   - 子域名（推荐）：CNAME bench → <用户名>.github.io
   - 裸域名：A 记录指向 185.199.108.153 / 185.199.109.153 / 185.199.110.153 / 185.199.111.153
   保存后等 TLS 证书签发，勾选 **Enforce HTTPS**。

> 国内访问 github.io 经常不稳定甚至被阻断。面向国内用户时，用自己的域名 + 国内对象存储/CDN（需备案）或香港/海外节点更稳；GitHub Pages 更适合内网、海外或临时分享。

> Pages 是 HTTPS 页面。若浏览器因混合内容策略拦截对 `http://127.0.0.1:18787` 的调用，Runner 模式请直接打开 `http://127.0.0.1:18787/`（Runner 同时托管页面和 API），或给 Runner 套一层 HTTPS 隧道。

## 局域网 / ZeroTier 访问

默认三个进程都只监听 127.0.0.1。要让同网段或 ZeroTier 的其他机器访问，改成监听 ZT 地址（或 0.0.0.0）：

```bash
python3 -m http.server 18081 --bind 0.0.0.0
python3 mock_server.py --host 0.0.0.0 --port 18080
python3 runner.py --host 0.0.0.0 --port 18787
```

然后从其他机器访问 http://<本机ZT-IP>:18081/（静态页）或 http://<本机ZT-IP>:18787/（Runner）。
页面对非 localhost 的访问会**自动**把 Runner 地址填成同主机的 18787 端口，不需要手动改。
如果只想开给 ZT，把 0.0.0.0 换成 ZT 网卡 IP（如 10.0.0.248）更收敛。

## CORS 备忘

- **vLLM**：启动加 --allowed-origins '["https://<用户名>.github.io"]'（不同版本参数略有差异，以 --help 为准）。
- **Ollama**：OLLAMA_ORIGINS=* 后重启 ollama serve。
- **SGLang / llama.cpp server**：查看对应版本的 CORS / 允许来源参数；最省事的是用 Runner 模式，服务端不需要开 CORS。
- **Runner**：Access-Control-Allow-Origin: *，页面可以从任何静态域名调用 http://127.0.0.1:18787。

## 已知边界

- 浏览器 HTTP/1.1 单域名约 6 个并发连接；HTTP/2 端点可更高，但取决于服务端。
- 客户端计时包含网络与网关；与引擎侧 Prometheus 指标会有差异，属于正常现象。
- 流式 ITL 是 chunk 间隔；服务端一次 flush 多个 token 时会偏高。
- API Key 默认只在页面内存；勾选「记住连接与 API Key」后以**明文**存本机 localStorage（方便下次打开直接测），点「清除记忆」删除。公共电脑/不可信环境不要勾选；也不要把 Key 放进 URL。
- 自签 HTTPS 证书需要先在浏览器里信任，否则 fetch 会失败。
- 提示词按字符比例近似目标 token 数；Excel 级别的精确 token 对齐需要服务端 tokenizer。

## 目录

```
index.html          页面结构
assets/app.css      样式
assets/bench.js     提示词 / 流式请求 / 指标聚合
assets/app.js       编排 / 图表 / 历史 / 导出
runner.py           本地高并发 Runner（stdlib，无依赖）
mock_server.py      假 OpenAI SSE 服务（用于验证页面）
```

## License

MIT。指标口径与产品形态参考 [上游与致谢](#上游与致谢) 中列出的项目，代码为独立实现；第三方声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
