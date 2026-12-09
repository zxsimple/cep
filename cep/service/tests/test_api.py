"""cep.api HTTP 层测试：契约、鉴权边界与账本落盘。

覆盖三条验收口径：

    - 契约：六个入口都按 OpenAPI 声明的形状返回，错误体固定带 code、retryable、
      allow_continue 与 details（D2 契约）；
    - 鉴权边界：身份只从请求头来，缺失即 401，请求体里的身份字段一律 422（D1 契约）；
    - 落账：成功路径落一条 success 记录，拦截路径落一条 blocked 记录，
      且两种记录都能经列表与详情接口检索到。

为什么不使用仓库里的 var/manifests：
    测试必须可重复、可并行、且不能在仓库里留下脏数据。因此每个测试会话都用
    tmp_path 造一个独立账本目录，通过 create_app(manifest_root=...) 注入。
    被测的仍是真实配置（config 目录）与真实账本实现，只是根目录换成了临时目录。

唯一的例外是契约导出用例：它必须跑真实脚本才能验证「生成的文件与代码一致」，
而脚本的输出路径固定为仓库根的 openapi.json。该文件的内容由代码确定性生成，
重复跑不会产生差异（用例同时断言 --check 通过），因此不会污染工作区。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from cep.api import create_app

#: 具备四个来源全部能力域 scope 的请求头。
FULL_HEADERS: dict[str, str] = {
    "X-CEP-Principal": "sub:u-chenxf@sf",
    "X-CEP-Scopes": "metric:read:sc,ontology:read:logistics,rag:read:kb",
}

#: 端到端任务文本：同时命中场景解析与两个指标口径。
E2E_TASK: str = "华南区域转运时效下降，异常率上升"

#: 正常解析请求体：只含业务输入，不含任何身份字段。
RESOLVE_BODY: dict[str, Any] = {
    "agent_id": "timeliness_agent",
    "task": E2E_TASK,
    "session_id": "session-api-001",
}


@pytest.fixture(scope="module")
def api_app(config_dir: Path, tmp_path_factory: pytest.TempPathFactory) -> FastAPI:
    """装配一个账本根目录指向临时目录的应用实例。

    使用模块级作用域：列表与详情用例需要前面用例落下的记录，重复装配会让
    「按场景检索」这类断言依赖执行顺序，反而更脆弱。
    """

    manifest_root = tmp_path_factory.mktemp("manifests")
    return create_app(config_dir=config_dir, manifest_root=manifest_root)


@pytest.fixture(scope="module")
def client(api_app: FastAPI) -> TestClient:
    """被测客户端。"""

    return TestClient(api_app)


@pytest.fixture()
def manifest_root(api_app: FastAPI) -> Path:
    """本次会话的账本根目录。"""

    return api_app.state.cep_state.manifest_writer.root


def _journal_files(root: Path) -> list[Path]:
    """列出账本根目录下的全部 JSONL 文件，按路径排序。"""

    return sorted(root.glob("**/*.jsonl"), key=lambda item: str(item))


def _read_lines(path: Path) -> list[dict[str, Any]]:
    """读取单个账本文件的全部行（含回写事件行）。"""

    return [
        json.loads(line)
        for line in path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]


def _resolve(client: TestClient, body: dict[str, Any] | None = None) -> Any:
    """发一次正常解析请求，返回响应对象。"""

    return client.post("/v1/context/resolve", json=body or RESOLVE_BODY, headers=FULL_HEADERS)


# -- 1. 健康检查 ---------------------------------------------------------


def test_healthz_reports_loaded_assets(client: TestClient) -> None:
    """健康检查要报出已装载的 Spec、场景与 Provider，且不做任何写入。"""

    response = client.get("/healthz")

    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok"
    assert body["specs_loaded"] > 0
    assert "timeliness-analysis" in body["profiles"]
    assert body["providers"] == ["metric_platform", "ontology", "rag"]


# -- 2. 成功解析并落账 ---------------------------------------------------


def test_resolve_success_returns_artifacts_and_writes_manifest(
    client: TestClient,
    manifest_root: Path,
) -> None:
    """正常解析要返回三段产物与两个标识，并在账本里落一条记录。"""

    before = len(_journal_files(manifest_root))
    response = _resolve(client)

    assert response.status_code == 200
    body = response.json()
    assert set(body) == {"bundle", "resolution", "decision", "manifest_id", "bundle_id"}
    assert body["manifest_id"].startswith("manifest_")
    assert body["bundle_id"].startswith("bundle_")
    assert body["resolution"]["resolved_profile"] == "timeliness-analysis"

    files = _journal_files(manifest_root)
    assert len(files) == before + 1

    target = files[-1]
    assert target.name == f"{body['manifest_id']}.jsonl"
    # 落盘位置必须是「日期目录 / 标识.jsonl」，日期由记录自身时间戳决定。
    assert target.parent.name.count("-") == 2

    lines = _read_lines(target)
    assert len(lines) == 1
    record = lines[0]
    assert record["outcome"] == "success"
    assert record["manifest_id"] == body["manifest_id"]
    assert record["principal_ref"] == FULL_HEADERS["X-CEP-Principal"]
    # Engine 不自算 token：落盘时 runtime_usage 必须为空，只能由网关回写。
    assert record["runtime_usage"] is None


# -- 3. 身份缺失 ---------------------------------------------------------


def test_resolve_without_principal_returns_auth_invalid(
    client: TestClient,
    manifest_root: Path,
) -> None:
    """缺少 X-CEP-Principal 时返回 401 AUTH_INVALID，且不落任何账本记录。"""

    before = _journal_files(manifest_root)
    response = client.post("/v1/context/resolve", json=RESOLVE_BODY)

    assert response.status_code == 401
    error = response.json()["error"]
    assert error["code"] == "AUTH_INVALID"
    assert error["retryable"] is True
    assert error["allow_continue"] is False
    assert error["details"]["header"] == "X-CEP-Principal"
    # 身份不确定时不落账：连主体都没有的记录没有审计意义。
    assert _journal_files(manifest_root) == before

    # 只给空白也算缺失，不允许「空白即匿名」这种隐式放行。
    blank = client.post(
        "/v1/context/resolve",
        json=RESOLVE_BODY,
        headers={"X-CEP-Principal": "   "},
    )
    assert blank.status_code == 401
    assert blank.json()["error"]["code"] == "AUTH_INVALID"


# -- 4. 请求体里的身份字段 -------------------------------------------------


def test_resolve_rejects_identity_field_in_body(
    client: TestClient,
    manifest_root: Path,
) -> None:
    """请求体里出现 user_id 时返回 422，并给出「身份必须通过请求头传递」的中文说明。"""

    before = _journal_files(manifest_root)
    response = _resolve(client, {**RESOLVE_BODY, "user_id": "u-chenxf"})

    assert response.status_code == 422
    error = response.json()["error"]
    assert error["code"] == "INVALID_REQUEST"
    assert error["allow_continue"] is False
    assert "身份必须通过请求头传递" in error["message"]
    assert "user_id" in error["message"]
    assert error["details"]["errors"][0]["loc"] == "body"
    assert _journal_files(manifest_root) == before

    # scopes 与 granted_scopes 同样属于身份信息，也要被拒在请求体之外。
    for key in ("scopes", "granted_scopes", "principal"):
        blocked = _resolve(client, {**RESOLVE_BODY, key: ["metric:read:sc"]})
        assert blocked.status_code == 422
        assert "身份必须通过请求头传递" in blocked.json()["error"]["message"]

    # 非身份字段的额外键仍由 extra=forbid 拦截，同样走 INVALID_REQUEST。
    extra = _resolve(client, {**RESOLVE_BODY, "unknown_field": 1})
    assert extra.status_code == 422
    assert extra.json()["error"]["code"] == "INVALID_REQUEST"


# -- 5. 越权（scope 为空）-------------------------------------------------


def test_resolve_without_scopes_is_permission_denied(
    client: TestClient,
    api_app: FastAPI,
    manifest_root: Path,
) -> None:
    """未授予任何 scope 时返回 403 PERMISSION_DENIED，并落一条 blocked 记录。

    这里用的是 403 而不是 424：零能力域是平台级准入被拒，客户端应引导去找
    权限管理员开通；424 留给「有权限但关键来源取不到」的数据侧问题。
    """

    response = client.post(
        "/v1/context/resolve",
        json=RESOLVE_BODY,
        headers={"X-CEP-Principal": FULL_HEADERS["X-CEP-Principal"], "X-CEP-Scopes": ""},
    )

    assert response.status_code == 403
    error = response.json()["error"]
    assert error["code"] == "PERMISSION_DENIED"
    assert error["retryable"] is False
    assert error["allow_continue"] is False
    assert error["details"]["reason"] == "no_capability_scope"
    # 被剔除的来源要能定位到具体 provider。
    dropped = error["details"]["dropped"]
    # openviking 无需能力域，零 scope 时仍保留，故不在剔除项里。
    assert {item["provider"] for item in dropped} == {
        "metric_platform",
        "ontology",
        "rag",
    }

    reader = api_app.state.cep_state.manifest_reader
    blocked = reader.list(limit=20, outcome="blocked")
    assert blocked, "越权拦截必须留下 outcome 为 blocked 的账本记录"

    record = blocked[0]
    assert record.outcome == "blocked"
    assert record.error is not None
    assert record.error["code"] == "PERMISSION_DENIED"
    assert record.principal_ref == FULL_HEADERS["X-CEP-Principal"]
    # 拦截发生在解析成功之后：重放得到的结果要能补进记录，供审计回答「本想去哪」。
    assert record.profile == "timeliness-analysis"
    assert record.spec_version == "1.0.0"
    assert {item["provider"] for item in record.dropped} == {
        "metric_platform",
        "ontology",
        "rag",
    }
    # 拦截记录同样不写任何用量。
    assert record.runtime_usage is None

    # 账本文件本身必须只有一行主记录，且 outcome 与读取视图一致。
    path = manifest_root / blocked[0].ts[:10] / f"{record.manifest_id}.jsonl"
    assert path.is_file()
    assert _read_lines(path)[0]["outcome"] == "blocked"


# -- 6. 场景零命中 -------------------------------------------------------


def test_resolve_unresolved_scene_returns_422(client: TestClient) -> None:
    """任务零命中且没有场景提示时返回 422 SCENE_UNRESOLVED（D2 的「该问用户」分支）。"""

    response = _resolve(
        client,
        {"agent_id": "timeliness_agent", "task": "帮我看看今天天气", "session_id": "s-weather"},
    )

    assert response.status_code == 422
    error = response.json()["error"]
    assert error["code"] == "SCENE_UNRESOLVED"
    assert error["retryable"] is False
    assert error["allow_continue"] is False
    assert "帮我看看今天天气" not in error["message"]

    # 与 SCENE_AMBIGUOUS 同属「该问用户」，但状态码与码值不同，客户端据此分流。
    assert error["code"] != "SPEC_VERSION_INVALID"


# -- 7. 账本检索 ---------------------------------------------------------


def test_list_manifests_filters_by_profile(client: TestClient) -> None:
    """按场景检索要能拿到条目，且每条的 outcome 都在固定词表内。"""

    response = client.get("/v1/manifests", params={"profile": "timeliness-analysis"}, headers=FULL_HEADERS)

    assert response.status_code == 200
    body = response.json()
    assert body["total"] == len(body["items"])
    assert body["total"] > 0
    for item in body["items"]:
        assert item["profile"] == "timeliness-analysis"
        assert item["outcome"] in {"success", "degraded", "blocked"}
        assert item["manifest_id"].startswith("manifest_")
        assert item["spec_version"] == "1.0.0"


def test_list_manifests_validates_pagination_and_outcome(client: TestClient) -> None:
    """limit 越界与 outcome 非法都要被接口契约拦住。"""

    assert client.get("/v1/manifests", params={"limit": 0}, headers=FULL_HEADERS).status_code == 422
    assert client.get("/v1/manifests", params={"limit": 201}, headers=FULL_HEADERS).status_code == 422
    bad_outcome = client.get("/v1/manifests", params={"outcome": "unknown"}, headers=FULL_HEADERS)
    assert bad_outcome.status_code == 422
    assert bad_outcome.json()["error"]["code"] == "INVALID_REQUEST"

    blocked = client.get("/v1/manifests", params={"outcome": "blocked"}, headers=FULL_HEADERS)
    assert blocked.status_code == 200
    assert all(item["outcome"] == "blocked" for item in blocked.json()["items"])


# -- 8. 账本详情 ---------------------------------------------------------


def test_get_manifest_detail_exposes_tools_and_dropped(client: TestClient) -> None:
    """详情接口要返回完整记录：字段集合与账本模型一致，不另造别名。"""

    created = _resolve(client)
    assert created.status_code == 200
    manifest_id = created.json()["manifest_id"]

    response = client.get(f"/v1/manifests/{manifest_id}", headers=FULL_HEADERS)

    assert response.status_code == 200
    record = response.json()
    assert record["manifest_id"] == manifest_id
    assert record["outcome"] == "success"
    # 工具清单来自 Bundle，口径约束随工具下发（能力供给模式）。
    assert len(record["tools_supplied"]) == 3
    tool_names = {item["name"] for item in record["tools_supplied"]}
    assert tool_names == {"query_metric", "query_ontology", "search_kb"}
    # 字段名只有一个来源：账本模型，与 08 文档「Manifest 节选」同源。
    assert record["dropped"] == []
    assert "precluded" not in record, "接口不得另造别名，否则调用方会对错的那套取值"
    assert record["budget_declared"]["max_input"] > record["budget_declared"]["output_reserve"]
    assert record["hash"].startswith("sha256:")

    missing = client.get("/v1/manifests/manifest_does_not_exist", headers=FULL_HEADERS)
    assert missing.status_code == 404
    assert missing.json()["error"]["code"] == "MANIFEST_NOT_FOUND"
    assert missing.json()["error"]["details"]["manifest_id"] == "manifest_does_not_exist"


# -- 9. 运行时用量回写 ---------------------------------------------------


#: 网关回写运行时用量时使用的请求头：本接口是网关专用入口，主体必须在白名单内。
GATEWAY_HEADERS: dict[str, str] = {"X-CEP-Principal": "svc:model-gateway"}

#: 一份合法的回写请求体，供「只差身份」的负向用例复用。
RUNTIME_USAGE_BODY: dict[str, Any] = {
    "input_tokens": 1234,
    "source": "model_gateway",
    "measured_by": "claude-agent-sdk",
}


def test_attach_runtime_usage_appends_event(client: TestClient) -> None:
    """回写用量要追加事件而不是改写主记录，读取视图要能合并出来。"""

    created = _resolve(client)
    manifest_id = created.json()["manifest_id"]

    response = client.post(
        f"/v1/manifests/{manifest_id}/runtime-usage",
        json={
            "input_tokens": 1234,
            "source": "model_gateway",
            "measured_by": "claude-agent-sdk",
        },
        headers=GATEWAY_HEADERS,
    )

    assert response.status_code == 200
    body = response.json()
    assert body["manifest_id"] == manifest_id
    assert body["appended"] is True
    assert body["runtime_usage"]["input_tokens"] == 1234

    detail = client.get(f"/v1/manifests/{manifest_id}", headers=FULL_HEADERS).json()
    assert detail["runtime_usage"] == {
        "input_tokens": 1234,
        "source": "model_gateway",
        "measured_by": "claude-agent-sdk",
    }

    # 回写不得改写主记录：账本文件里应是「一行主记录 + 一行事件」。
    path = Path(client.app.state.cep_state.manifest_writer.root) / detail["ts"][:10] / (
        f"{manifest_id}.jsonl"
    )
    lines = _read_lines(path)
    assert len(lines) == 2
    assert lines[0]["runtime_usage"] is None
    assert lines[1]["event"] == "runtime_usage"

    # 用量字段受契约约束：负数与缺字段都要被拒。
    assert (
        client.post(
            f"/v1/manifests/{manifest_id}/runtime-usage",
            json={"input_tokens": -1, "source": "gw", "measured_by": "x"},
            headers=GATEWAY_HEADERS,
        ).status_code
        == 422
    )
    missing = client.post(
        "/v1/manifests/manifest_does_not_exist/runtime-usage",
        json={"input_tokens": 1, "source": "gw", "measured_by": "x"},
        headers=GATEWAY_HEADERS,
    )
    assert missing.status_code == 404
    assert missing.json()["error"]["code"] == "MANIFEST_NOT_FOUND"


def test_attach_runtime_usage_without_principal_returns_auth_invalid(
    client: TestClient,
) -> None:
    """不带 X-CEP-Principal 时返回 401 AUTH_INVALID，且账本用量保持为空。"""

    created = _resolve(client)
    manifest_id = created.json()["manifest_id"]

    response = client.post(
        f"/v1/manifests/{manifest_id}/runtime-usage",
        json=RUNTIME_USAGE_BODY,
    )

    assert response.status_code == 401
    error = response.json()["error"]
    assert error["code"] == "AUTH_INVALID"
    assert error["allow_continue"] is False
    assert error["details"]["header"] == "X-CEP-Principal"
    # 身份不确定时不回写：账本里不能出现「不知道是谁报的」用量。
    assert client.get(f"/v1/manifests/{manifest_id}", headers=FULL_HEADERS).json()["runtime_usage"] is None


def test_attach_runtime_usage_rejects_non_writer_principal(
    client: TestClient,
) -> None:
    """非白名单主体回写返回 403 PERMISSION_DENIED，且账本用量保持为空。"""

    created = _resolve(client)
    manifest_id = created.json()["manifest_id"]
    # 回写前：这条记录还没有任何实测用量。
    assert client.get(f"/v1/manifests/{manifest_id}", headers=FULL_HEADERS).json()["runtime_usage"] is None

    response = client.post(
        f"/v1/manifests/{manifest_id}/runtime-usage",
        json=RUNTIME_USAGE_BODY,
        headers={"X-CEP-Principal": "sub:u-alice@sf"},
    )

    assert response.status_code == 403
    error = response.json()["error"]
    assert error["code"] == "PERMISSION_DENIED"
    assert error["retryable"] is False
    assert error["allow_continue"] is False
    # 说明必须点明「网关专用入口」，否则调用方会去排查 scope 而不是职责边界。
    assert "网关专用回写入口" in error["message"]
    assert "普通业务主体不可写入账本用量" in error["message"]
    assert error["details"]["principal"] == "sub:u-alice@sf"
    assert "svc:model-gateway" in error["details"]["allowed_principals"]

    # 关键断言：403 之后账本用量仍为 null，且文件里只有主记录一行。
    detail = client.get(f"/v1/manifests/{manifest_id}", headers=FULL_HEADERS).json()
    assert detail["runtime_usage"] is None
    path = Path(client.app.state.cep_state.manifest_writer.root) / detail["ts"][:10] / (
        f"{manifest_id}.jsonl"
    )
    assert len(_read_lines(path)) == 1



# -- 10. 工具取数 --------------------------------------------------------


def test_tools_invoke_returns_fragments_with_source_uri(client: TestClient) -> None:
    """按用途取数要返回自带出处的片段，每条都带版本与有效期。"""

    response = client.post(
        "/v1/tools/invoke",
        json={
            "task": E2E_TASK,
            "purpose": "metric_definitions",
            "constraints": {"measure": "转运时效", "definition_version": "v2.3"},
        },
        headers=FULL_HEADERS,
    )

    assert response.status_code == 200
    body = response.json()
    assert body["provider_id"] == "metric_platform"
    assert body["purpose"] == "metric_definitions"
    assert body["fragments"], "口径取数必须返回片段"
    for fragment in body["fragments"]:
        assert fragment["source_uri"].startswith("metric://")
        assert fragment["version"] == "v2.3"
        assert fragment["valid_from"] is not None
        assert fragment["taint"] is False
        assert fragment["instruction_channel"] == "evidence"
    assert body["filtered_out"] == 0
    assert isinstance(body["latency_ms"], int)
    assert body["warnings"] == []

    # 身份仍是必需的：没有主体就没有再次鉴权的依据。
    anonymous = client.post(
        "/v1/tools/invoke",
        json={"task": E2E_TASK, "purpose": "metric_definitions"},
    )
    assert anonymous.status_code == 401
    assert anonymous.json()["error"]["code"] == "AUTH_INVALID"

    # 未登记的用途属于接口用法问题，返回 400 而不是 500。
    unmapped = client.post(
        "/v1/tools/invoke",
        json={"task": E2E_TASK, "purpose": "no_such_purpose"},
        headers=FULL_HEADERS,
    )
    assert unmapped.status_code == 400
    assert unmapped.json()["error"]["code"] == "TOOL_UNMAPPED"


def test_tools_invoke_without_scope_returns_empty_with_warning(client: TestClient) -> None:
    """scope 不足时取数为空但请求成功，由调用方按 criticality 裁决是否阻断。"""

    response = client.post(
        "/v1/tools/invoke",
        json={
            "task": E2E_TASK,
            "purpose": "historical_cases_and_sop",
            "constraints": {"max_results": 2},
        },
        headers={"X-CEP-Principal": FULL_HEADERS["X-CEP-Principal"]},
    )

    assert response.status_code == 200
    body = response.json()
    assert body["fragments"] == []
    assert body["filtered_out"] == 1
    assert any("scope" in warning for warning in body["warnings"])


# -- 请求追踪标识 --------------------------------------------------------


def test_error_body_carries_request_id(client: TestClient) -> None:
    """错误体要回显 X-Request-Id，便于与网关日志对齐。"""

    response = client.post(
        "/v1/context/resolve",
        json=RESOLVE_BODY,
        headers={"X-Request-Id": "req-abc-123"},
    )

    assert response.status_code == 401
    assert response.json()["error"]["request_id"] == "req-abc-123"


# -- 11 与 12. 契约导出与漂移检查 ----------------------------------------


def test_export_openapi_script_writes_contract(service_root: Path) -> None:
    """跑真实导出脚本要生成契约文件，且路径数不少于六个。"""

    completed = subprocess.run(
        [sys.executable, "scripts/export_openapi.py"],
        cwd=service_root,
        capture_output=True,
        text=True,
        check=False,
        timeout=180,
    )

    assert completed.returncode == 0, completed.stderr
    assert "路径数：" in completed.stdout

    spec_path = service_root.parent / "openapi.json"
    assert spec_path.is_file()
    spec = json.loads(spec_path.read_text(encoding="utf-8"))
    assert len(spec["paths"]) >= 6
    assert spec["info"]["title"] == "CEP Context Engineering Platform"
    assert spec["info"]["version"] == "0.3.0"
    # 三条边界必须写进对外描述，避免调用方误判当前能力水平。
    assert "能力供给" in spec["info"]["description"]
    assert "不自算 token" in spec["info"]["description"]
    assert "MVP 降级方案" in spec["info"]["description"]


def test_export_openapi_check_passes_on_fresh_contract(service_root: Path) -> None:
    """刚生成的契约必须能通过 --check（退出码 0），这是 CI 防漂移的闸门。"""

    completed = subprocess.run(
        [sys.executable, "scripts/export_openapi.py", "--check"],
        cwd=service_root,
        capture_output=True,
        text=True,
        check=False,
        timeout=180,
    )

    assert completed.returncode == 0, completed.stdout + completed.stderr
    assert "契约一致" in completed.stdout


# -- 账本读接口的身份要求 ------------------------------------------------


def test_list_manifests_requires_principal(client: TestClient) -> None:
    """账本列表要求身份：审计记录不得匿名读取。

    读权限的要求高于写权限——用量字段被匿名读走，等于把各场景的调用规模与
    失败分布暴露给任何网络可达者，而这正是竞争分析最想看的信息。
    """

    response = client.get("/v1/manifests")

    assert response.status_code == 401
    error = response.json()["error"]
    assert error["code"] == "AUTH_INVALID"
    assert error["details"]["header"] == "X-CEP-Principal"


def test_get_manifest_requires_principal(client: TestClient) -> None:
    """账本详情同样要求身份，且缺身份时不泄漏记录是否存在。"""

    created = _resolve(client)
    assert created.status_code == 200
    manifest_id = created.json()["manifest_id"]

    # 匿名访问：先判身份，再判记录存在性，所以不存在的标识与存在的标识同样返回 401，
    # 攻击者无法用状态码差异探测哪些标识真实存在。
    for target in (manifest_id, "manifest_does_not_exist"):
        response = client.get(f"/v1/manifests/{target}")
        assert response.status_code == 401
        assert response.json()["error"]["code"] == "AUTH_INVALID"
