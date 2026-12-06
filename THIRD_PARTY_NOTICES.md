# Third-Party Notices

This project is an independent implementation. It references methodology and product ideas from the projects below. No source code from these projects is copied into this repository; if that changes, the original copyright header and full license text will be added here.

## NVIDIA Hyperflare benchmark scripts

- Source: https://github.com/NVIDIA/hyperflare-inference (`bench/scripts/benchmark_prefill.py`, `benchmark_ds41_decode.py`)
- Copyright: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
- License: Apache License 2.0 — https://www.apache.org/licenses/LICENSE-2.0
- Used for: the "Aggregate decode" common decode window in `benchmark_ds41_decode.py` (`start = max(first token)`, `end = min(end)`, count tokens inside the window) and the end-to-end prefill measurement in `benchmark_prefill.py`.

## llm-inference-bench

- Source: https://github.com/local-inference-lab/llm-inference-bench
- License: not declared in the repository as of 2026-12-06; check the upstream repository before reuse.
- Used for: concurrency x context matrix methodology, TTFT/ITL, effective concurrency.

## llm_speedtest

- Source: https://github.com/gengchaogit/llm_speedtest
- License: MIT
- Original author: 纸鸢随风 (Bilibili) and DeepSeek-R1-0528; modified/maintained by gengchaogit.
- Used for: browser-first test UI, token calibration, history and export product shape.
