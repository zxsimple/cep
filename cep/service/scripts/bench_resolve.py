"""resolve 与本地渲染的性能基线（cep/scripts/bench_resolve.py）。

【要回答的问题】
09 计划遗留一项「性能未校准」。本次改造把「每轮向 CEP 发 /v1/context/resolve」
换成「挂载期取一次 Profile，之后本地渲染回合段」，因此必须给出两组数字：

    A. 改造前每轮的代价：服务端流水线一次 resolve 的各阶段耗时
       （resolve / route / build / total），以及经真实 HTTP 走一遍的端到端耗时；
    B. 改造后每轮的代价：运行时本地渲染回合段的耗时（含本地账本落盘）。

两者相减就是解耦带来的单轮延迟收益；再按「挂载期只付一次 Profile 编译与拉取」
摊到轮数上，得到首轮摊销与稳态值。

【三条测量纪律】
    1. 分位数必须由原始样本算。只报平均值会把长尾抹平，而「偶发的几十毫秒」
       恰恰是每轮回源最容易暴露的问题。本脚本保留全部原始样本，P50/P95/P99 用
       线性插值（与 numpy 的默认口径一致），并把样本数写进产物。
    2. 服务端耗时取流水线自己测的那一份（ResolveResult.latency_ms）。在评测层
       另计一遍 total 会与账本里的分段对不上，两套数字放一起只会让人怀疑数据。
    3. 本地渲染必须是真实现，不是同构复算。为此本脚本生成一份真实的编译产物
       落进临时 home 的 Profile 缓存，再把「CEP 不可达」的地址交给运行时，让
       它走离线缓存分支挂载，然后驱动真实的 agent/pre-step 逐轮渲染。这样测到
       的是 runtime/src/index.js 里那个函数，而不是我在 Python 里重写一遍的近似。

【为什么 HTTP 那一组是可选的】
它需要在进程内起一个 uvicorn 实例（账本指向临时目录，绝不写仓库 var/manifests）。
起不来时（例如环境里没有 uvicorn）整份报告仍然可用：改造前的数字退化为进程内
流水线耗时，并在 mode 字段里如实标明 http 还是 inproc，不静默替换口径。

用法：

    .venv/bin/python scripts/bench_resolve.py
    .venv/bin/python scripts/bench_resolve.py --iterations 500 --skip-http
    .venv/bin/python scripts/bench_resolve.py --out ../var/bench/manual.json

默认落盘到 <代码根>/var/bench/bench-<时间戳>.json，并同时更新 latest.json。
路径一律从本文件位置推导，不写死绝对路径（整个 cep 目录会被移动）。

约定：注释与错误信息使用中文（全角标点），标识符使用英文；本文件不出现反引号。
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from datetime import date, datetime
from pathlib import Path
from typing import Any, Final

# ---- 路径推导：本文件位于 <代码根>/service/scripts，向上两级即代码根 ----
SCRIPT_PATH: Final[Path] = Path(__file__).resolve()
SERVICE_DIR: Final[Path] = SCRIPT_PATH.parents[1]
CODE_ROOT: Final[Path] = SCRIPT_PATH.parents[2]
DEFAULT_CONFIG_DIR: Final[Path] = CODE_ROOT / "config"
DEFAULT_OUT_DIR: Final[Path] = CODE_ROOT / "var" / "bench"
RUNTIME_DIR: Final[Path] = CODE_ROOT / "runtime"

#: 评测与基线统一使用的场景。当前配置里只有这一个已发布场景。
SCENE: Final[str] = "timeliness-analysis"

#: 基准日：与测试快照一致，避免脚本跨日运行时口径版本漂移导致数字不可比。
ON_DATE: Final[date] = date(2026, 12, 7)

#: 分位数口径。
PERCENTILES: Final[tuple[int, ...]] = (50, 95, 99)

#: 每个分位数都报这些统计量，缺一个就没法判断长尾是否被首轮冷启动污染。
SUMMARY_KEYS: Final[tuple[str, ...]] = ("p50", "p95", "p99", "min", "max", "mean")


def _percentile(samples: list[float], percent: int) -> float:
    """按线性插值取分位数（与 numpy 的默认口径一致）。

    参数:
        samples: 原始样本，元素为毫秒。
        percent: 1 到 99 之间的百分位。

    返回:
        分位数值；样本为空时返回 0。

    说明:
        不用最近秩法：样本只有 200 个时，最近秩会把 P99 直接取成最大值，读起来
        像「每 100 轮就有一次等于最坏情况」，与实际分布不符。
    """

    if not samples:
        return 0.0
    ordered = sorted(samples)
    if len(ordered) == 1:
        return ordered[0]
    position = (len(ordered) - 1) * (percent / 100.0)
    lower = int(position)
    upper = min(lower + 1, len(ordered) - 1)
    weight = position - lower
    return ordered[lower] * (1.0 - weight) + ordered[upper] * weight


def summarize(samples: list[float]) -> dict[str, float]:
    """把一组毫秒样本汇总成分位数与极值（保留三位小数）。

    参数:
        samples: 原始样本。

    返回:
        含 count 与 p50/p95/p99/min/max/mean 的字典。保留三位小数与服务端
        LatencyMs 的口径一致，避免两处精度不同导致横向比较失真。
    """

    if not samples:
        return {"count": 0}
    summary: dict[str, float] = {"count": len(samples)}
    for percent in PERCENTILES:
        summary["p" + str(percent)] = round(_percentile(samples, percent), 3)
    summary["min"] = round(min(samples), 3)
    summary["max"] = round(max(samples), 3)
    summary["mean"] = round(sum(samples) / len(samples), 3)
    return summary


def build_pipeline(config_dir: Path) -> Any:
    """装配一次流水线（只做一次：装配耗时不是每轮代价，不能混进分位数）。

    参数:
        config_dir: 配置目录。

    返回:
        ContextPipeline 实例。
    """

    from cep.pipeline import ContextPipeline

    return ContextPipeline.from_config(config_dir)


def bench_inproc_resolve(pipeline: Any, iterations: int, warmup: int) -> dict[str, Any]:
    """进程内连续跑 resolve，采集各阶段耗时。

    参数:
        pipeline: 已装配的流水线。
        iterations: 有效样本数。
        warmup: 预热轮数（不采集）。首个样本含 import 后的首次执行、缓存未命中等
            一次性开销，混进分位数会把 P50 抬高，读的人会以为稳态就是这么慢。

    返回:
        含 stages（每个阶段一份 summary）与 samples（原始样本）的字典。
    """

    from cep.pipeline import ResolveRequest

    task = "分析华南区域本周转运时效下降的原因，给出指标口径、证据与改进建议"
    scopes = ["metric:read:sc", "ontology:read:logistics", "rag:read:kb"]

    def once(index: int) -> dict[str, float]:
        """跑一次 resolve，返回四个耗时（毫秒）。"""

        request = ResolveRequest(
            agent_id="cep-bench",
            task=task,
            session_id="bench-" + str(index),
            granted_scopes=list(scopes),
            runtime={"bench": True},
        )
        started = time.perf_counter()
        result = pipeline.resolve(
            request,
            bundle_id="bundle-bench-" + str(index),
            manifest_id="bench-" + str(index),
            route_id="route-bench-" + str(index),
            on_date=ON_DATE,
        )
        wall_ms = (time.perf_counter() - started) * 1000.0
        timings = result.latency_ms
        return {
            "resolve": timings.resolve,
            "route": timings.route,
            "build": timings.build,
            # total_pipeline 取流水线自己测的那一份；total_wall 是外部实测，
            # 两者差值即「调用方视角的额外开销」，分开报，不混成一个数。
            "total_pipeline": timings.total,
            "total_wall": wall_ms,
        }

    for index in range(warmup):
        once(-1 - index)

    collected: dict[str, list[float]] = {
        "resolve": [],
        "route": [],
        "build": [],
        "total_pipeline": [],
        "total_wall": [],
    }
    for index in range(iterations):
        sample = once(index)
        for key in collected:
            collected[key].append(float(sample[key]))

    return {
        "iterations": iterations,
        "warmup": warmup,
        "stages": {key: summarize(values) for key, values in collected.items()},
        "samples": {key: values for key, values in collected.items()},
    }


def bench_local_turn_render(
    config_dir: Path,
    iterations: int,
    warmup: int,
) -> dict[str, Any]:
    """测运行时本地渲染回合段的耗时（真实 JS 实现，走离线缓存分支）。

    做法：
        1. 用真实配置编译一份 Profile，落进临时 home 的 Profile 缓存；
        2. 把 cepBaseUrl 指向必然连不上的地址，让运行时走「CEP 不可达 + 有缓存」
           的离线分支挂载——这一分支不需要任何桩服务，且正好是解耦收益的场景；
        3. 挂载一次，然后驱动真实的 agent/pre-step 逐轮渲染并采集耗时。

    为什么不在 Python 里复算一遍渲染逻辑：那样测到的是我重写的近似实现，与
    runtime/src/index.js 里真正执行的函数不是同一段代码，数字不可用于决策。

    参数:
        config_dir: 配置目录。
        iterations: 有效样本数。
        warmup: 预热轮数。

    返回:
        含 summary、samples 与附加信息（注入文本长度、账本记录数）的字典。
    """

    from cep.pipeline import ContextPipeline
    from cep.profile import compile_profile

    pipeline = build_pipeline(config_dir)
    loaded = pipeline.registry.require_published(SCENE)
    profile = compile_profile(
        SCENE,
        loaded,
        pipeline.router.tool_catalog,
        pipeline.router.measure_catalog,
        prompt_catalog=pipeline.builder.prompt_catalog,
        rules=pipeline.rules,
    )
    profile_payload = profile.model_dump(mode="json")

    home = Path(tempfile.mkdtemp(prefix="cep-bench-render-"))
    try:
        cache_dir = home / "profiles"
        cache_dir.mkdir(parents=True, exist_ok=True)
        envelope = {
            "schema": "cep-profile-cache/v1",
            "scene": SCENE,
            "etag": '"' + str(profile_payload["spec_hash"]) + '"',
            # 缓存时刻取当下：这份缓存是新鲜配置，不该走超期告警分支。
            "fetched_at": datetime.now().astimezone().isoformat(timespec="seconds"),
            "profile": profile_payload,
        }
        (cache_dir / (SCENE + ".json")).write_text(
            json.dumps(envelope, ensure_ascii=False),
            encoding="utf-8",
        )

        result = _drive_node_turn_render(home, iterations, warmup)
    finally:
        shutil.rmtree(home, ignore_errors=True)

    samples = [float(value) for value in result.get("samples", [])]
    return {
        "iterations": iterations,
        "warmup": warmup,
        "summary": summarize(samples),
        "samples": samples,
        "injected_text_bytes": result.get("text_bytes", 0),
        "note": (
            "真实 JS 实现的 agent/pre-step 逐轮耗时（runtime/src/index.js），"
            "含本地账本 JSONL 落盘与场景解析，不含任何网络往返"
        ),
    }


def _drive_node_turn_render(home: Path, iterations: int, warmup: int) -> dict[str, Any]:
    """在 Node 子进程里挂载运行时并逐轮渲染，取回每轮耗时。

    参数:
        home: 隔离 home（含已写好的 Profile 缓存）。
        iterations: 有效样本数。
        warmup: 预热轮数。

    返回:
        Node 侧打印的 JSON（samples 为毫秒数组）。

    说明:
        用 node --input-type=module --eval 内联脚本，不新增仓库文件。相对 import
        以进程工作目录为基准，因此 cwd 必须是 runtime 目录。
    """

    if not (RUNTIME_DIR / "src" / "index.js").is_file():
        raise RuntimeError(
            "未找到运行时入口：" + str(RUNTIME_DIR / "src" / "index.js") + "。"
            "本地渲染基线依赖参考运行时源码，请确认 runtime 目录完整"
        )

    script = _NODE_SCRIPT
    completed = subprocess.run(
        [
            _node_executable(),
            "--input-type=module",
            "--eval",
            script,
            str(home),
            str(iterations),
            str(warmup),
        ],
        cwd=str(RUNTIME_DIR),
        capture_output=True,
        text=True,
        timeout=600,
        check=False,
    )
    if completed.returncode != 0:
        raise RuntimeError(
            "本地渲染基线失败（Node 退出码 " + str(completed.returncode) + "）：\n"
            + completed.stderr[-4000:]
        )

    # Node 侧只打印一行 JSON 结论；其余日志都在 stderr，互不污染。
    payload = None
    for line in completed.stdout.splitlines():
        text = line.strip()
        if not text.startswith("{"):
            continue
        try:
            payload = json.loads(text)
        except json.JSONDecodeError:
            continue
    if payload is None:
        raise RuntimeError("本地渲染基线未取到 JSON 结论，Node 输出：" + completed.stdout[-2000:])
    return payload


def _node_executable() -> str:
    """确定 node 解释器。

    优先级：PATH 里的 node（Makefile 的 bench 目标会把运行时 bin 目录前置）→
    宿主约定的 DSH_NODE_EXECUTABLE → 报错。

    不内置任何绝对路径：整个 cep 目录会被移动，写死宿主安装位置只会在换机器后
    失效，而且失效方式是一条莫名其妙的「找不到 node」。找不到时直接说清楚怎么补。
    """

    found = shutil.which("node")
    if found is not None:
        return found

    from_env = os.environ.get("DSH_NODE_EXECUTABLE", "").strip()
    if from_env != "" and Path(from_env).is_file():
        return from_env

    raise RuntimeError(
        "未找到 node 解释器：本地渲染基线需要 Node 运行参考运行时。"
        "请把运行时 node/bin 加入 PATH（make bench 会自动前置），"
        "或用 DSH_NODE_EXECUTABLE 指定 node 的可执行文件路径"
    )


def _pick_free_port() -> int:
    """取一个当前空闲的本地端口。"""

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


def bench_http_resolve(
    config_dir: Path,
    iterations: int,
    warmup: int,
) -> dict[str, Any]:
    """经真实 HTTP 跑 200 次 /v1/context/resolve 与 /v1/profiles/{scene}。

    用进程内起 uvicorn（线程）而不是测试客户端：本组数字要回答「改造前每一轮
    真实要付出多少延迟」，TestClient 走的是直接 ASGI 调用，少了套接字与 HTTP
    解析，会把代价系统性低估。

    账本根目录指向临时目录：基线运行不该往仓库 var/manifests 里塞 200 条无关记录。

    参数:
        config_dir: 配置目录。
        iterations: 有效样本数。
        warmup: 预热轮数。

    返回:
        含 resolve 与 profile 两组 summary 的字典；起不来时带 skipped 原因。
    """

    try:
        import httpx
        import uvicorn
    except ImportError as exc:  # pragma: no cover - 依赖缺失时如实跳过
        return {"skipped": "缺少依赖：" + str(exc)}

    from cep.api.app import create_app

    temp_manifest = Path(tempfile.mkdtemp(prefix="cep-bench-manifests-"))
    port = _pick_free_port()
    base_url = "http://127.0.0.1:" + str(port)

    app = create_app(config_dir=config_dir, manifest_root=temp_manifest)
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()

    try:
        _wait_ready(base_url, timeout_seconds=30.0)
        headers = {
            "X-CEP-Principal": "sub:cep-bench@sf",
            "X-CEP-Scopes": "metric:read:sc,ontology:read:logistics,rag:read:kb",
            "Content-Type": "application/json",
        }
        body = {
            "agent_id": "cep-bench",
            "task": "分析华南区域本周转运时效下降的原因，给出指标口径、证据与改进建议",
            "session_id": "bench-http",
            "runtime": {"bench": True},
        }

        resolve_samples: list[float] = []
        profile_samples: list[float] = []
        with httpx.Client(timeout=30.0) as client:
            for index in range(warmup):
                _post_resolve(client, base_url, headers, body, index, ON_DATE)

            for index in range(iterations):
                started = time.perf_counter()
                response = _post_resolve(client, base_url, headers, body, index, ON_DATE)
                elapsed = (time.perf_counter() - started) * 1000.0
                if response.status_code != 200:
                    raise RuntimeError(
                        "HTTP resolve 未返回 200，实际 " + str(response.status_code)
                        + "：" + response.text[:500]
                    )
                resolve_samples.append(elapsed)

            for index in range(iterations):
                started = time.perf_counter()
                response = client.get(
                    base_url + "/v1/profiles/" + SCENE,
                    headers={"X-CEP-Principal": headers["X-CEP-Principal"],
                             "X-CEP-Scopes": headers["X-CEP-Scopes"]},
                )
                elapsed = (time.perf_counter() - started) * 1000.0
                if response.status_code != 200:
                    raise RuntimeError(
                        "HTTP 取 Profile 未返回 200，实际 " + str(response.status_code)
                        + "：" + response.text[:500]
                    )
                profile_samples.append(elapsed)
    finally:
        server.should_exit = True
        thread.join(timeout=10.0)
        shutil.rmtree(temp_manifest, ignore_errors=True)

    return {
        "mode": "http",
        "iterations": iterations,
        "warmup": warmup,
        "resolve": summarize(resolve_samples),
        "profile_get": summarize(profile_samples),
        "samples": {"resolve": resolve_samples, "profile_get": profile_samples},
    }


def _post_resolve(
    client: Any,
    base_url: str,
    headers: dict[str, str],
    body: dict[str, Any],
    index: int,
    on_date: date | None,
) -> Any:
    """发一次 resolve 请求。index 只用于让 session_id 有区分度。"""

    payload = dict(body)
    payload["session_id"] = "bench-http-" + str(index)
    params = {} if on_date is None else {"on_date": on_date.isoformat()}
    return client.post(base_url + "/v1/context/resolve", headers=headers, json=payload, params=params)


def _wait_ready(base_url: str, timeout_seconds: float) -> None:
    """等待 /healthz 就绪；超时直接报错，不带着未就绪的服务继续测。"""

    import httpx

    deadline = time.perf_counter() + timeout_seconds
    while time.perf_counter() < deadline:
        try:
            response = httpx.get(base_url + "/healthz", timeout=1.0)
        except Exception:  # noqa: BLE001 - 就绪探测期间任何异常都只代表「还没起」
            time.sleep(0.05)
            continue
        if response.status_code == 200:
            return
        time.sleep(0.05)
    raise RuntimeError("HTTP 基线：服务在 " + str(timeout_seconds) + " 秒内未就绪（/healthz 未返回 200）")


def compare(
    inproc: dict[str, Any],
    local_render: dict[str, Any],
    http_result: dict[str, Any],
    profile_compile: dict[str, Any],
) -> dict[str, Any]:
    """把三组数字折算成「改造前 vs 改造后」的对比结论。

    口径：
        before_per_turn_ms：改造前每一轮的代价。有 HTTP 那一组就用它（真实往返），
            否则退化为进程内流水线耗时，并在口径字段里标明。
        after_per_turn_ms：改造后每一轮的代价，即本地渲染回合段。
        mount_once_ms：改造后挂载期的一次性代价（取 Profile 的 HTTP 往返）。
        break_even_turns：一次性代价需要多少轮摊平。

    参数:
        inproc: 进程内 resolve 结果。
        local_render: 本地渲染结果。
        http_result: HTTP 结果（可能带 skipped）。
        profile_compile: Profile 编译耗时结果。

    返回:
        对比结论字典。
    """

    before_source = "http_resolve_total" if http_result.get("mode") == "http" else "inproc_total_wall"
    if before_source == "http_resolve_total":
        before = float(http_result["resolve"]["p50"])
    else:
        before = float(inproc["stages"]["total_wall"]["p50"])

    # 把「改造前」这一份拆成两段：业务逻辑（进程内流水线）与传输开销（HTTP 往返）。
    # 这个拆解直接决定了结论该怎么读——若业务逻辑只有几十微秒，那节省下来的
    # 几乎全部是一次往返的成本，解耦的收益就与「CEP 部署在多远」强相关。
    pipeline_only = float(inproc["stages"]["total_wall"]["p50"])
    transport = before - pipeline_only if before_source == "http_resolve_total" else 0.0

    after = float(local_render["summary"].get("p50", 0.0))
    mount_once = float(http_result.get("profile_get", {}).get("p50", 0.0)) if http_result.get("mode") == "http" else 0.0

    saved = before - after
    speedup = (before / after) if after > 0 else None
    break_even = (mount_once / saved) if saved > 0 else None

    return {
        "before_source": before_source,
        "before_per_turn_ms": round(before, 3),
        "before_pipeline_only_ms": round(pipeline_only, 3),
        "before_transport_overhead_ms": round(transport, 3),
        "after_per_turn_ms": round(after, 3),
        "saved_per_turn_ms": round(saved, 3),
        "speedup": None if speedup is None else round(speedup, 2),
        "mount_once_ms": round(mount_once, 3),
        "profile_compile_p50_ms": round(float(profile_compile["summary"].get("p50", 0.0)), 3),
        "break_even_turns": None if break_even is None else round(break_even, 2),
        "note": (
            "改造前=每次向 CEP 发 /v1/context/resolve 的端到端耗时；"
            "改造后=运行时本地渲染回合段耗时（零网络，含本地账本 JSONL 落盘，故为保守上界）；"
            "挂载期一次性代价为取一次 Profile 的往返，只在会话开始时支付"
        ),
    }


def bench_profile_compile(config_dir: Path, iterations: int, warmup: int) -> dict[str, Any]:
    """测 Profile 编译耗时（挂载期 CEP 侧的一次性成本）。

    单独测的理由：改造后 CEP 不再每轮做 resolve，改成「按请求编译 Profile」。
    若编译变贵，解耦只是把服务端压力从一个端点搬到另一个端点，必须看得见。

    参数:
        config_dir: 配置目录。
        iterations: 有效样本数。
        warmup: 预热轮数。

    返回:
        含 summary 与 samples 的字典。
    """

    from cep.profile import compile_profile

    pipeline = build_pipeline(config_dir)
    loaded = pipeline.registry.require_published(SCENE)

    def once() -> float:
        started = time.perf_counter()
        compile_profile(
            SCENE,
            loaded,
            pipeline.router.tool_catalog,
            pipeline.router.measure_catalog,
            prompt_catalog=pipeline.builder.prompt_catalog,
            rules=pipeline.rules,
        )
        return (time.perf_counter() - started) * 1000.0

    for _ in range(warmup):
        once()
    samples = [once() for _ in range(iterations)]
    return {
        "iterations": iterations,
        "warmup": warmup,
        "summary": summarize(samples),
        "samples": samples,
    }


def raw_samples(report: dict[str, Any]) -> dict[str, Any]:
    """收集报告里全部原始样本，便于事后重算分位数或换口径。"""

    collected: dict[str, Any] = {}
    for key in ("inproc_resolve", "local_turn_render", "profile_compile"):
        section = report.get(key, {})
        samples = section.get("samples")
        if isinstance(samples, dict):
            for name, values in samples.items():
                collected[key + "." + name] = values
        elif isinstance(samples, list):
            collected[key] = samples
    http_section = report.get("http")
    if isinstance(http_section, dict) and isinstance(http_section.get("samples"), dict):
        for name, values in http_section["samples"].items():
            collected["http." + name] = values
    return collected


def render_text(report: dict[str, Any]) -> str:
    """把报告渲染成终端可读的中文摘要。"""

    lines: list[str] = []
    lines.append("CEP resolve 性能基线")
    lines.append("  场景：" + str(report["scene"]) + "，样本数：" + str(report["iterations"]))
    lines.append("  环境：Python " + str(report["environment"]["python"]) + "，"
                 + str(report["environment"]["platform"]))

    lines.append("")
    lines.append("[服务端流水线 resolve（改造前每轮的进程内代价）]")
    stages = report["inproc_resolve"]["stages"]
    lines.append("  " + _row("阶段", [str(p) + "%" for p in PERCENTILES] + ["min", "max", "mean"]))
    for name in ("resolve", "route", "build", "total_pipeline", "total_wall"):
        lines.append("  " + _row(name, _values(stages.get(name, {}))))

    http_section = report.get("http", {})
    if http_section.get("mode") == "http":
        lines.append("")
        lines.append("[HTTP 端到端（改造前每一轮的真实代价，含套接字与落账）]")
        lines.append("  " + _row("端点", [str(p) + "%" for p in PERCENTILES] + ["min", "max", "mean"]))
        lines.append("  " + _row("POST /v1/context/resolve", _values(http_section["resolve"])))
        lines.append("  " + _row("GET  /v1/profiles/{scene}", _values(http_section["profile_get"])))
    else:
        lines.append("")
        lines.append("[HTTP 端到端] 已跳过：" + str(http_section.get("skipped", "未执行")))

    lines.append("")
    lines.append("[运行时本地渲染回合段（改造后每轮的真实代价，零网络）]")
    lines.append("  " + _row("本地渲染", _values(report["local_turn_render"]["summary"])))
    lines.append("  注入文本长度：" + str(report["local_turn_render"]["injected_text_bytes"]) + " 字节")

    lines.append("")
    lines.append("[Profile 编译（挂载期一次性代价）]")
    lines.append("  " + _row("compile_profile", _values(report["profile_compile"]["summary"])))

    headers = report["comparison"]
    lines.append("")
    lines.append("[解耦前后对比]")
    lines.append("  改造前每轮：" + str(headers["before_per_turn_ms"]) + " ms（口径 "
                 + str(headers["before_source"]) + "）")
    lines.append("    其中业务逻辑：" + str(headers["before_pipeline_only_ms"]) + " ms，"
                 "传输开销：" + str(headers["before_transport_overhead_ms"]) + " ms")
    lines.append("  改造后每轮：" + str(headers["after_per_turn_ms"]) + " ms（含本地账本落盘）")
    lines.append("  单轮节省：" + str(headers["saved_per_turn_ms"]) + " ms")
    if headers.get("speedup") is not None:
        lines.append("  加速比：" + str(headers["speedup"]) + " 倍")
    if headers.get("break_even_turns") is not None:
        lines.append("  挂载期一次性 " + str(headers["mount_once_ms"]) + " ms，"
                     + str(headers["break_even_turns"]) + " 轮后摊平")
    return "\n".join(lines)


def _values(summary: dict[str, Any]) -> list[str]:
    """把一份 summary 按固定顺序取成字符串列表。"""

    if not summary:
        return ["-"] * (len(PERCENTILES) + 3)
    return [str(summary.get(key, "-")) for key in SUMMARY_KEYS]


def _row(label: str, values: list[str]) -> str:
    """拼一行等宽表格（中文标签按两字符宽度对齐由人眼容错，不做精确排版）。"""

    return label.ljust(28) + "  ".join(value.rjust(9) for value in values)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    """解析命令行参数。"""

    parser = argparse.ArgumentParser(
        prog="bench_resolve.py",
        description="resolve 与本地渲染的性能基线：连续跑 N 次，报告 P50/P95/P99 与解耦前后对比。",
    )
    parser.add_argument(
        "--config-dir",
        default=str(DEFAULT_CONFIG_DIR),
        help="配置目录，缺省为本脚本所在代码根下的 config。",
    )
    parser.add_argument(
        "--iterations",
        type=int,
        default=200,
        help="有效样本数，缺省 200。",
    )
    parser.add_argument(
        "--warmup",
        type=int,
        default=20,
        help="预热轮数，缺省 20；预热样本不计入分位数。",
    )
    parser.add_argument(
        "--out",
        default=None,
        help="JSON 落盘路径；缺省为 <代码根>/var/bench/bench-<时间戳>.json。",
    )
    parser.add_argument(
        "--skip-http",
        action="store_true",
        help="跳过 HTTP 那一组（不起 uvicorn，改造前数字退化为进程内耗时）。",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="只在标准输出打印 JSON，不打印中文摘要。",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    """入口：跑完三组测量，落盘 JSON，打印摘要。

    参数:
        argv: 命令行参数；None 取 sys.argv。

    返回:
        进程退出码：0 表示全部测量成功。
    """

    args = parse_args(argv)
    if args.iterations <= 0:
        raise SystemExit("--iterations 必须为正整数：没有样本就无法给出分位数。")
    if args.warmup < 0:
        raise SystemExit("--warmup 不能为负数。")

    config_dir = Path(args.config_dir).resolve()
    if not (config_dir / "cep.config.yaml").is_file():
        raise SystemExit(
            "配置目录里没有 cep.config.yaml：" + str(config_dir)
            + "。请用 --config-dir 指向正确的配置目录"
        )

    started_at = datetime.now().astimezone()

    print("[bench] 进程内 resolve：" + str(args.iterations) + " 次 …", flush=True)
    pipeline = build_pipeline(config_dir)
    inproc = bench_inproc_resolve(pipeline, args.iterations, args.warmup)

    print("[bench] Profile 编译：" + str(args.iterations) + " 次 …", flush=True)
    profile_compile = bench_profile_compile(config_dir, args.iterations, args.warmup)

    print("[bench] 本地渲染回合段（真实运行时）：" + str(args.iterations) + " 次 …", flush=True)
    local_render = bench_local_turn_render(config_dir, args.iterations, args.warmup)

    if args.skip_http:
        http_result: dict[str, Any] = {"skipped": "按 --skip-http 跳过"}
    else:
        print("[bench] HTTP 端到端（临时 uvicorn）：" + str(args.iterations) + " 次 …", flush=True)
        http_result = bench_http_resolve(config_dir, args.iterations, args.warmup)

    finished_at = datetime.now().astimezone()
    comparison = compare(inproc, local_render, http_result, profile_compile)

    report: dict[str, Any] = {
        "schema": "cep-bench/v1",
        "scene": SCENE,
        "iterations": args.iterations,
        "warmup": args.warmup,
        "on_date": ON_DATE.isoformat(),
        "started_at": started_at.isoformat(timespec="seconds"),
        "finished_at": finished_at.isoformat(timespec="seconds"),
        "duration_seconds": round((finished_at - started_at).total_seconds(), 3),
        "environment": {
            "python": platform.python_version(),
            "platform": platform.platform(),
            "machine": platform.machine(),
            "node": _node_version(),
        },
        "inproc_resolve": inproc,
        "profile_compile": profile_compile,
        "local_turn_render": local_render,
        "http": http_result,
        "comparison": comparison,
    }
    report["raw_samples"] = raw_samples(report)

    out_path = Path(args.out).resolve() if args.out is not None else DEFAULT_OUT_DIR / (
        "bench-" + started_at.strftime("%Y%m%dT%H%M%S") + ".json"
    )
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    latest = out_path.parent / "latest.json"
    latest.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    if args.json:
        print(json.dumps({key: value for key, value in report.items() if key != "raw_samples"},
                         ensure_ascii=False, indent=2))
    else:
        print("")
        print(render_text(report))
        print("")
        print("已落盘：" + str(out_path))
        print("已更新：" + str(latest))
    return 0


def _node_version() -> str | None:
    """取 node 版本，取不到返回 None（只影响报告可读性，不影响测量）。"""

    try:
        completed = subprocess.run(
            [_node_executable(), "--version"],
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
    except (RuntimeError, OSError):
        return None
    if completed.returncode != 0:
        return None
    return completed.stdout.strip() or None


#: Node 侧内联脚本：离线挂载运行时并逐轮驱动 agent/pre-step，打印一行 JSON。
#:
#: 参数（process.argv 末尾三项）：隔离 home、有效样本数、预热轮数。
#: 不写临时文件、不改仓库代码：用的就是运行时真实的插件入口 apply()。
_NODE_SCRIPT: Final[str] = """
import { apply } from './src/index.js'

// --eval 模式下 process.argv 的头部与脚本文件模式不同（没有脚本路径占位），
// 因此按「末尾三个位置参数」取，而不是按固定下标，避免整个基线悄悄测错对象。
const extra = process.argv.slice(-3)
const home = extra[0]
const iterations = Number(extra[1])
const warmup = Number(extra[2])

const sections = []
const registrations = new Map()
const listeners = new Map()
const ctx = {
  systemPrompt: {
    section: (section) => { sections.push(section) }
  },
  tools: {
    register: (definition) => { registrations.set(definition.name, definition) },
    restrict: () => {}
  },
  on: (event, handler) => {
    if (!listeners.has(event)) listeners.set(event, [])
    listeners.get(event).push({ handler })
  }
}

// cepBaseUrl 指向必然连不上的地址：走「CEP 不可达 + 有缓存」的离线分支，
// 既不依赖桩服务，也正是解耦收益所在的那条路径。
await apply(ctx, {
  cepBaseUrl: 'http://127.0.0.1:1',
  principal: 'sub:cep-bench@sf',
  scopes: ['metric:read:sc', 'ontology:read:logistics', 'rag:read:kb'],
  sceneHint: 'timeliness-analysis',
  agentId: 'cep-bench',
  failOpen: true,
  cepHome: home,
  httpTimeoutMs: 2000,
  manifestAutoFlush: false
})

const entries = listeners.get('agent/pre-step')
if (entries === undefined || entries.length === 0) {
  console.error('未注册 agent/pre-step，无法测本地渲染')
  process.exit(2)
}
const preStep = entries[0].handler

const task = '分析华南区域本周转运时效下降的原因，给出指标口径、证据与改进建议'
const agent = { session: { id: 'bench-local' }, ctx: { tools: {} } }

async function runTurn(turn) {
  const messages = [
    { id: 'm-' + turn, role: 'user', content: [{ type: 'text', text: task }], source: { kind: 'user' } }
  ]
  return preStep(
    { agent, turn, step: 1, signal: new AbortController().signal, messages },
    async () => ({ kind: 'enter', messages })
  )
}

let textBytes = 0
for (let index = 0; index < warmup; index += 1) {
  await runTurn(-1 - index)
}

const samples = []
for (let index = 0; index < iterations; index += 1) {
  const started = process.hrtime.bigint()
  const decided = await runTurn(index)
  const elapsed = Number(process.hrtime.bigint() - started) / 1e6
  samples.push(elapsed)
  const injected = decided.messages.length > 1 ? decided.messages[decided.messages.length - 1] : null
  if (injected !== null) {
    textBytes = Buffer.byteLength(injected.content[0].text, 'utf8')
  }
}

console.log(JSON.stringify({ samples, text_bytes: textBytes }))
"""


if __name__ == "__main__":
    sys.exit(main())
