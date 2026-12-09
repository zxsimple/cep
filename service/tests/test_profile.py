"""Profile 编译、能力凭证、Provider 直读与批量账本上报的测试。

覆盖四条交付线：

    P1  编译产物：字段齐全且通过 pydantic 校验、同一 Spec 编译两次字节一致、
        tools[].constraints 固化了场景级口径、intent_rules 被正确带出；
    P1  下发端点：GET /v1/profiles/{name} 返回 200 与 ETag、If-None-Match
        命中 304、场景不存在返回 404、零能力域返回 403；
    P2  能力凭证：验签通过、签名被篡改被拒、过期被拒、有效期按 900 秒截断；
    P2  直连与回写：providers/{id}/read 用凭证鉴权可取数、缺身份 401、
        scope 不足 403；manifests/batch 同一批提交两次第二次全部 skipped。

为什么不用仓库里的 var/manifests：测试必须可重复、不能在仓库里留下脏数据。
因此账本根目录指向 tmp_path，被测的仍是真实配置（config 目录）与真实实现。

确定性用例注入固定的 compiled_at：编译时间戳本身可自由变化，它不参与
spec_hash；只有固定它才能断言「产物字节一致」。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from cep.api import create_app
from cep.core.errors import CEPError
from cep.manifest import DETERMINISTIC_ROUTE, content_digest, now_iso
from cep.pipeline import ContextPipeline
from cep.profile import (
    MAX_TOKEN_TTL_SECONDS,
    Profile,
    CapabilityTokenError,
    ProfileProvider,
    ProfileTool,
    compile_profile,
    issue_capability_token,
    verify_capability_token,
)
from cep.provider import ProviderRegistry

#: 具备三个来源全部能力域 scope 的请求头。
FULL_HEADERS: dict[str, str] = {
    "X-CEP-Principal": "sub:u-chenxf@sf",
    "X-CEP-Scopes": "metric:read:sc,ontology:read:logistics,rag:read:kb",
}

#: 被测场景名，与 config/specs 下的目录名一致。
SCENE: str = "timeliness-analysis"

#: 用于断言确定性的固定编译时刻。
FIXED_COMPILED_AT: str = "2026-12-08T12:00:00+08:00"


@pytest.fixture(scope="module")
def api_app(config_dir: Path, tmp_path_factory: pytest.TempPathFactory) -> FastAPI:
    """装配一个账本根目录指向临时目录的应用实例。"""

    manifest_root = tmp_path_factory.mktemp("profile-manifests")
    return create_app(config_dir=config_dir, manifest_root=manifest_root)


@pytest.fixture(scope="module")
def client(api_app: FastAPI) -> TestClient:
    """被测客户端。"""

    return TestClient(api_app)


@pytest.fixture(scope="module")
def pipeline(config_dir: Path) -> ContextPipeline:
    """已装载真实配置的流水线，供编译产物用例直接调用编译器。"""

    return ContextPipeline.from_config(config_dir)


def _compile(pipeline: ContextPipeline, *, compiled_at: str = FIXED_COMPILED_AT) -> Any:
    """按真实配置编译一份 Profile 产物。"""

    loaded = pipeline.registry.require_published(SCENE)
    return compile_profile(
        SCENE,
        loaded,
        pipeline.router.tool_catalog,
        pipeline.router.measure_catalog,
        prompt_catalog=pipeline.builder.prompt_catalog,
        rules=pipeline.rules,
        compiled_at=compiled_at,
    )


def _manifest_payload(manifest_id: str) -> dict[str, Any]:
    """构造一条可通过校验的账本记录（批量上报用例的输入）。

    摘要必须用 content_digest 按模型归一化后的内容计算：手工拼的字典与
    model_dump 的结果序列化不同，算出的摘要与 verify_digest 永远对不上。
    """

    body: dict[str, Any] = {
        "manifest_id": manifest_id,
        "bundle_id": f"bundle_{manifest_id}",
        "spec_version": "1.0.0",
        "profile": SCENE,
        "principal_ref": "sub:u-chenxf@sf",
        "resolved_by": "intent_rules",
        "preloaded": [],
        "tools_supplied": [],
        "decisions": {"route": DETERMINISTIC_ROUTE, "degraded": []},
        "conflicts": [],
        "dropped": [],
        "budget_declared": {
            "max_input": 12000,
            "output_reserve": 3000,
            "degrade_order": ["optional_memory"],
        },
        "runtime_usage": None,
        "latency_ms": {"resolve": 0.1, "route": 0.2, "build": 0.3, "total": 0.6},
        "outcome": "success",
        "error": None,
    }
    return {**body, "hash": content_digest(body), "ts": now_iso()}


def _issue_token(
    client: TestClient,
    *,
    scopes: list[str] | None = None,
    ttl_seconds: int | None = 300,
    headers: dict[str, str] | None = None,
) -> dict[str, Any]:
    """经接口签发一张能力凭证并返回响应体。"""

    body: dict[str, Any] = {
        "principal": "sub:u-chenxf@sf",
        "scopes": ["metric:read:sc"] if scopes is None else scopes,
        "scene": SCENE,
    }
    if ttl_seconds is not None:
        body["ttl_seconds"] = ttl_seconds
    response = client.post(
        "/v1/capability-tokens",
        json=body,
        headers=FULL_HEADERS if headers is None else headers,
    )
    assert response.status_code == 200, response.text
    return response.json()


# -- P1：编译产物 -------------------------------------------------------


def test_compile_profile_fields_complete(pipeline: ContextPipeline) -> None:
    """编译产物字段齐全，且能原样通过 pydantic 校验。"""

    profile = _compile(pipeline)

    assert profile.schema_version == 1
    assert profile.profile_name == SCENE
    assert profile.spec_version == "1.0.0"
    assert profile.spec_hash.startswith("sha256:")
    assert len(profile.spec_hash) == len("sha256:") + 64
    assert profile.compiled_at == FIXED_COMPILED_AT
    assert profile.ttl_seconds == 300
    assert profile.budget.max_input > profile.budget.output_reserve
    assert profile.budget.degrade_order
    assert profile.policy["authorization"] == "required"
    assert profile.turn_template.section == "task_context"
    assert profile.turn_template.content.strip()
    assert profile.fail_closed.on_critical_missing is True
    assert profile.fail_closed.on_measure_conflict == "fail_closed"
    assert [item.section for item in profile.stable_sections] == ["role_and_constraints"]
    assert {item.name for item in profile.tools} == {
        "query_metric",
        "query_ontology",
        "search_kb",
    }

    # 重新校验：产物本身就是契约，序列化再装载必须仍然通过。
    revalidated = type(profile).model_validate(profile.model_dump(mode="json"))
    assert revalidated.model_dump(mode="json") == profile.model_dump(mode="json")


def test_compile_profile_is_deterministic(pipeline: ContextPipeline) -> None:
    """同一 Spec 编译两次 spec_hash 一致，且产物序列化后逐字节一致。"""

    first = _compile(pipeline)
    second = _compile(pipeline)

    assert first.spec_hash == second.spec_hash
    assert json.dumps(
        first.model_dump(mode="json"), ensure_ascii=False, sort_keys=True
    ) == json.dumps(second.model_dump(mode="json"), ensure_ascii=False, sort_keys=True)

    # 摘要只覆盖 Spec 内容：换一个编译时刻不应改变 spec_hash。
    other = _compile(pipeline, compiled_at="2026-12-09T08:30:00+08:00")
    assert other.spec_hash == first.spec_hash
    assert other.compiled_at != first.compiled_at


def test_compile_profile_materializes_measures(pipeline: ContextPipeline) -> None:
    """tools 的 constraints 里固化了 measure 与 definition_version（非空）。"""

    profile = _compile(pipeline)
    tools = {tool.name: tool for tool in profile.tools}

    metric_constraints = tools["query_metric"].constraints
    assert metric_constraints["measure"] == "转运时效"
    assert metric_constraints["definition_version"] == "v2.3"
    assert metric_constraints["valid_from"] == "2026-11-01"
    # 工具目录原本声明的约束必须同时保留。
    assert metric_constraints["require_source_uri"] is True

    # 完整口径清单在每个工具上都可读（多口径场景不丢口径）。
    for tool in profile.tools:
        measures = tool.constraints["measures"]
        assert [item["measure"] for item in measures] == ["转运时效"]
        assert measures[0]["definition_version"] == "v2.3"
        assert tool.constraints, "工具约束不允许为空"

    # 知识库工具的基线约束（max_results）不得被口径常量覆盖丢失。
    assert tools["search_kb"].constraints["max_results"] == 5
    assert tools["search_kb"].authz["scope"] == "rag:read:kb"


def test_compile_profile_carries_intent_rules(pipeline: ContextPipeline) -> None:
    """intent_rules 被正确带出，且只包含本场景的 active 规则。"""

    profile = _compile(pipeline)

    assert profile.intent_rules, "场景规则必须随产物下发，否则运行时无法本地判定"
    rule = profile.intent_rules[0]
    assert rule.profile == SCENE
    assert rule.rule_id.startswith("rule_")
    assert "时效" in rule.keywords
    assert "华南区域" in rule.entities
    assert 0.0 <= rule.score <= 1.0
    assert all(item.profile == SCENE for item in profile.intent_rules)

    # 只保留本场景规则：planned 规则与其它场景的规则不得混进产物。
    assert "客诉" not in rule.keywords


def test_compile_profile_rejects_name_mismatch(pipeline: ContextPipeline) -> None:
    """场景名与 Spec 声明不一致时编译失败（产物名不能与内容脱节）。"""

    loaded = pipeline.registry.require_published(SCENE)
    with pytest.raises(CEPError) as excinfo:
        compile_profile(
            "other-scene",
            loaded,
            pipeline.router.tool_catalog,
            pipeline.router.measure_catalog,
            prompt_catalog=pipeline.builder.prompt_catalog,
            rules=pipeline.rules,
        )
    assert excinfo.value.details["reason"] == "profile_name_mismatch"


# -- P1：下发端点 -------------------------------------------------------


def test_get_profile_returns_etag(client: TestClient) -> None:
    """GET /v1/profiles/{name} 返回 200，并带由整份产物派生的 ETag。

    这里与旧断言不同（旧断言为 spec_hash 等于 ETag）：ETag 必须覆盖编译产物，
    不能只覆盖 Spec 文件。判据是「产物内容有没有变」——编译器升级后即使 Spec
    一字未改，产物形状也会变（例如新增 channel 字段），若 ETag 仍只看 spec_hash，
    热缓存客户端会一直收到 304、继续用旧产物，且完全静默。
    """

    response = client.get(f"/v1/profiles/{SCENE}", headers=FULL_HEADERS)

    assert response.status_code == 200, response.text
    etag = response.headers.get("etag")
    assert etag is not None
    assert etag.strip('"').startswith("sha256:")
    assert response.headers.get("cache-control") == "private, no-cache"

    body = response.json()
    assert body["profile_name"] == SCENE
    # ETag 覆盖的字段多于 spec_hash，两者不应相等；相等说明实现退回了旧口径。
    assert body["spec_hash"] != etag.strip('"')
    assert body["tools"][0]["constraints"]


def test_profile_etag_tracks_artifact_not_spec_hash(pipeline: ContextPipeline) -> None:
    """产物内容变化时 ETag 必须变化，即使 spec_hash 不变。

    这是修复「热缓存永不升级」那个静默缺陷的回归用例。缺陷现场：编译器新增
    channel 字段后，Spec 文件一字未改，spec_hash 不变，于是 ETag 不变，
    条件请求返回 304，运行时继续使用没有 channel 的旧 Profile，判定「只能走
    http 代理」，整条通道化改造对已缓存客户端完全失效，而日志里看不出异常。

    用构造的两份 Profile 直接比较，不依赖编译器版本：只要「内容不同则摘要不同」
    成立，这个缺陷就不会复发。
    """

    from cep.api.routes import _profile_etag

    base = _compile(pipeline)
    drifted = base.model_copy(deep=True)
    drifted.tools[0].channel = "cli"

    assert base.spec_hash == drifted.spec_hash, "前提：两份产物的 spec_hash 相同"
    assert _profile_etag(base) != _profile_etag(drifted), (
        "产物内容不同但 ETag 相同：热缓存客户端将永远收不到更新"
    )


def test_profile_etag_ignores_compiled_at(pipeline: ContextPipeline) -> None:
    """compiled_at 不参与 ETag：它是元数据，算进去会让缓存永远失效。"""

    from cep.api.routes import _profile_etag

    base = _compile(pipeline)
    later = base.model_copy(deep=True)
    later.compiled_at = "2026-12-31T23:59:59+08:00"

    assert _profile_etag(base) == _profile_etag(later), (
        "compiled_at 参与了 ETag：每次编译都会换 ETag，条件请求必然 200，缓存形同虚设"
    )


def test_get_profile_if_none_match_returns_304(client: TestClient) -> None:
    """带正确 If-None-Match 时返回 304，且不带响应体。"""

    first = client.get(f"/v1/profiles/{SCENE}", headers=FULL_HEADERS)
    etag = first.headers["etag"]

    second = client.get(
        f"/v1/profiles/{SCENE}",
        headers={**FULL_HEADERS, "If-None-Match": etag},
    )
    assert second.status_code == 304
    assert second.content == b""
    # 304 仍必须回带 ETag，否则客户端无法续期缓存。
    assert second.headers.get("etag") == etag

    # 与当前产物不匹配的 ETag 必须回 200（否则配置变更永远下发不出去）。
    stale = client.get(
        f"/v1/profiles/{SCENE}",
        headers={**FULL_HEADERS, "If-None-Match": '"sha256:deadbeef"'},
    )
    assert stale.status_code == 200


def test_get_profile_unknown_scene_returns_404(client: TestClient) -> None:
    """不存在的场景返回 404，错误码沿用统一错误体。"""

    response = client.get("/v1/profiles/not-exist-scene", headers=FULL_HEADERS)

    assert response.status_code == 404
    error = response.json()["error"]
    assert error["code"] == "PROFILE_NOT_FOUND"
    assert error["retryable"] is False
    assert error["allow_continue"] is False
    assert error["details"]["profile_name"] == "not-exist-scene"
    assert "timeliness-analysis" in error["details"]["available_profiles"]


def test_get_profile_requires_scopes(client: TestClient) -> None:
    """零能力域的主体不可获取编译产物（403 PERMISSION_DENIED）。"""

    response = client.get(
        f"/v1/profiles/{SCENE}",
        headers={"X-CEP-Principal": "sub:u-chenxf@sf"},
    )

    assert response.status_code == 403
    assert response.json()["error"]["code"] == "PERMISSION_DENIED"
    assert response.json()["error"]["details"]["reason"] == "no_scope_granted"

    # 缺主体一律 401，且错误体形状一致。
    missing = client.get(f"/v1/profiles/{SCENE}")
    assert missing.status_code == 401
    assert missing.json()["error"]["code"] == "AUTH_INVALID"


# -- P2：能力凭证 -------------------------------------------------------


def test_capability_token_verifies() -> None:
    """签发的凭证可验签通过，claims 与签发参数一致。"""

    token, claims = issue_capability_token(
        principal="sub:u-chenxf@sf",
        scopes=["metric:read:sc", "rag:read:kb", "metric:read:sc", "  "],
        scene=SCENE,
        ttl_seconds=120,
        now=1_800_000_000,
        secret="test-secret",
    )

    # 两段式结构：载荷段与签名段。
    assert token.count(".") == 1

    verified = verify_capability_token(token, now=1_800_000_060, secret="test-secret")
    assert verified == claims
    assert verified.sub == "sub:u-chenxf@sf"
    assert verified.scene == SCENE
    # scope 去空白、去重，但顺序保持首次出现。
    assert verified.scopes == ("metric:read:sc", "rag:read:kb")
    assert verified.exp - verified.iat == 120


def test_capability_token_tampered_signature_rejected(client: TestClient) -> None:
    """签名被篡改时验签失败，直读端点返回 401。"""

    token, _ = issue_capability_token(
        principal="sub:u-chenxf@sf",
        scopes=["metric:read:sc"],
        scene=SCENE,
        now=1_800_000_000,
        secret="test-secret",
    )
    payload_segment, signature_segment = token.split(".")
    tampered = f"{payload_segment}.{signature_segment[:-4]}AAAA"

    with pytest.raises(CapabilityTokenError) as excinfo:
        verify_capability_token(tampered, now=1_800_000_001, secret="test-secret")
    assert excinfo.value.reason == "bad_signature"

    response = client.post(
        "/v1/providers/metric_platform/read",
        json={"purpose": "metric_definitions", "task": "华南区域转运时效下降"},
        headers={"Authorization": f"Bearer {tampered}"},
    )
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "AUTH_INVALID"
    assert response.json()["error"]["details"]["reason"] == "capability_token_bad_signature"

    # 换一把密钥同样是签名不匹配：凭证不能跨密钥使用。
    with pytest.raises(CapabilityTokenError):
        verify_capability_token(token, now=1_800_000_001, secret="another-secret")


def test_capability_token_expired_rejected(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """过期凭证被拒（401），且错误原因可定位到「已过期」而不是「验签失败」。

    这里显式注入 CEP_TOKEN_SECRET 并用同一把密钥签发一张早已过期的凭证：
    只有签名可信时，服务端的拒绝原因才是 expired。若用另一把密钥签发，
    端点会先在验签处拒绝，这条用例就证明不了「过期会被拒」。
    """

    monkeypatch.setenv("CEP_TOKEN_SECRET", "expired-case-secret")
    issued_at = int(time.time()) - 3600
    token, claims = issue_capability_token(
        principal="sub:u-chenxf@sf",
        scopes=["metric:read:sc"],
        scene=SCENE,
        ttl_seconds=30,
        now=issued_at,
        secret="expired-case-secret",
    )

    with pytest.raises(CapabilityTokenError) as excinfo:
        verify_capability_token(token)
    assert excinfo.value.reason == "expired"
    assert claims.exp == issued_at + 30

    response = client.post(
        "/v1/providers/metric_platform/read",
        json={"purpose": "metric_definitions", "task": "华南区域转运时效下降"},
        headers={"Authorization": f"Bearer {token}"},
    )
    assert response.status_code == 401
    error = response.json()["error"]
    assert error["code"] == "AUTH_INVALID"
    assert error["details"]["reason"] == "capability_token_expired"


def test_capability_token_ttl_capped_at_max(client: TestClient) -> None:
    """ttl_seconds 超过 900 按 900 截断，响应里如实返回真实过期时刻。"""

    body = _issue_token(client, ttl_seconds=100_000)
    claims = verify_capability_token(body["token"])

    assert claims.exp - claims.iat == MAX_TOKEN_TTL_SECONDS
    assert body["expires_at"].endswith("+00:00")
    assert body["scopes"] == ["metric:read:sc"]
    assert body["scene"] == SCENE


def test_capability_token_rejects_scope_escalation(client: TestClient) -> None:
    """请求签发的 scope 超出调用方自身授权范围时 403（签发是提权动作）。"""

    response = client.post(
        "/v1/capability-tokens",
        json={
            "principal": "sub:u-chenxf@sf",
            "scopes": ["metric:read:sc", "admin:write:all"],
            "scene": SCENE,
        },
        headers=FULL_HEADERS,
    )

    assert response.status_code == 403
    error = response.json()["error"]
    assert error["code"] == "PERMISSION_DENIED"
    assert error["details"]["escalated_scopes"] == ["admin:write:all"]

    # 场景不存在时 404：凭证只能绑定已发布场景。
    unknown = client.post(
        "/v1/capability-tokens",
        json={
            "principal": "sub:u-chenxf@sf",
            "scopes": ["metric:read:sc"],
            "scene": "not-exist-scene",
        },
        headers=FULL_HEADERS,
    )
    assert unknown.status_code == 404
    assert unknown.json()["error"]["code"] == "PROFILE_NOT_FOUND"


# -- P2：Provider 直读 --------------------------------------------------


def test_provider_read_with_capability_token(client: TestClient) -> None:
    """providers/{id}/read 用凭证鉴权可用，返回带出处的片段。"""

    body = _issue_token(client, scopes=["metric:read:sc"])

    response = client.post(
        "/v1/providers/metric_platform/read",
        json={
            "purpose": "metric_definitions",
            "constraints": {"measure": "转运时效", "definition_version": "v2.3"},
            "task": "华南区域转运时效下降，异常率上升",
        },
        headers={"Authorization": f"Bearer {body['token']}"},
    )

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["provider_id"] == "metric_platform"
    assert payload["purpose"] == "metric_definitions"
    assert payload["principal"] == "sub:u-chenxf@sf"
    assert payload["scene"] == SCENE
    assert payload["fragments"], "口径约束命中时必须返回片段"
    fragment = payload["fragments"][0]
    assert fragment["version"] == "v2.3"
    assert fragment["source_uri"].startswith("metric://")
    assert payload["filtered_out"] == 0
    assert payload["latency_ms"] >= 0

    # 过渡期形态：请求头身份同样可用，但此时没有场景绑定。
    header_based = client.post(
        "/v1/providers/metric_platform/read",
        json={
            "purpose": "metric_definitions",
            "constraints": {"measure": "转运时效"},
            "task": "华南区域转运时效下降",
        },
        headers=FULL_HEADERS,
    )
    assert header_based.status_code == 200, header_based.text
    assert header_based.json()["scene"] is None


def test_provider_read_requires_identity(client: TestClient) -> None:
    """两种身份形态都缺失时 401 AUTH_INVALID。"""

    response = client.post(
        "/v1/providers/metric_platform/read",
        json={"purpose": "metric_definitions", "task": "华南区域转运时效下降"},
    )

    assert response.status_code == 401
    error = response.json()["error"]
    assert error["code"] == "AUTH_INVALID"
    assert error["details"]["reason"] == "principal_missing"

    # 非 Bearer 方案不被当作凭证，回落到请求头身份；两者都没有则 401。
    basic = client.post(
        "/v1/providers/metric_platform/read",
        json={"purpose": "metric_definitions", "task": "华南区域转运时效下降"},
        headers={"Authorization": "Basic dXNlcjpwYXNz"},
    )
    assert basic.status_code == 401


def test_provider_read_rejects_scope_not_granted(client: TestClient) -> None:
    """凭证未授予该用途所需 scope 时 403 PERMISSION_DENIED。"""

    body = _issue_token(client, scopes=["rag:read:kb"])

    response = client.post(
        "/v1/providers/metric_platform/read",
        json={"purpose": "metric_definitions", "task": "华南区域转运时效下降"},
        headers={"Authorization": f"Bearer {body['token']}"},
    )

    assert response.status_code == 403
    error = response.json()["error"]
    assert error["code"] == "PERMISSION_DENIED"
    assert error["details"]["required_scope"] == "metric:read:sc"
    assert error["details"]["reason"] == "scope_not_granted"

    # 提供方未注册时 404。
    unknown = client.post(
        "/v1/providers/not-registered/read",
        json={"purpose": "metric_definitions", "task": "华南区域转运时效下降"},
        headers=FULL_HEADERS,
    )
    assert unknown.status_code == 404
    assert unknown.json()["error"]["code"] == "PROVIDER_NOT_FOUND"


def test_provider_read_rejects_scene_without_source(client: TestClient) -> None:
    """凭证绑定的场景没有声明该来源时 403（数据级 ACL 的落点）。"""

    # scope 覆盖该用途所需能力域，唯一不成立的是「场景未声明这一路来源」：
    # 时效分析场景声明的是 metric_platform:metric_definitions，
    # 把知识库的用途打到指标平台上必须被拦住。
    body = _issue_token(client, scopes=["rag:read:kb"])

    response = client.post(
        "/v1/providers/metric_platform/read",
        json={"purpose": "historical_cases_and_sop", "task": "华南区域转运时效下降"},
        headers={"Authorization": f"Bearer {body['token']}"},
    )

    assert response.status_code == 403
    error = response.json()["error"]
    assert error["code"] == "PERMISSION_DENIED"
    assert error["details"]["reason"] == "capability_scene_source_not_declared"
    declared = {(item["provider"], item["purpose"]) for item in error["details"]["declared_sources"]}
    assert ("metric_platform", "metric_definitions") in declared
    assert ("rag", "historical_cases_and_sop") in declared


# -- P2：批量账本上报 ---------------------------------------------------


def test_manifest_batch_is_idempotent(client: TestClient) -> None:
    """同一批提交两次，第二次全部 skipped。"""

    records = [_manifest_payload("manifest_batch_001"), _manifest_payload("manifest_batch_002")]

    first = client.post(
        "/v1/manifests/batch",
        json={"records": records},
        headers=FULL_HEADERS,
    )
    assert first.status_code == 200, first.text
    assert first.json()["appended"] == 2
    assert first.json()["skipped"] == 0
    assert first.json()["appended_ids"] == ["manifest_batch_001", "manifest_batch_002"]

    second = client.post(
        "/v1/manifests/batch",
        json={"records": records},
        headers=FULL_HEADERS,
    )
    assert second.status_code == 200, second.text
    assert second.json()["appended"] == 0
    assert second.json()["skipped"] == 2
    assert second.json()["skipped_ids"] == ["manifest_batch_001", "manifest_batch_002"]

    # 落盘后可由详情接口回查，证明追加的是真实记录而不是被静默丢弃。
    detail = client.get("/v1/manifests/manifest_batch_001", headers=FULL_HEADERS)
    assert detail.status_code == 200
    assert detail.json()["profile"] == SCENE


def test_manifest_batch_rejects_untrusted_principal(client: TestClient) -> None:
    """不在白名单且不是 sub: 前缀的主体不可追加账本记录。"""

    response = client.post(
        "/v1/manifests/batch",
        json={"records": [_manifest_payload("manifest_batch_denied")]},
        headers={
            "X-CEP-Principal": "svc:some-other-service",
            "X-CEP-Scopes": "metric:read:sc",
        },
    )

    assert response.status_code == 403
    error = response.json()["error"]
    assert error["code"] == "PERMISSION_DENIED"
    assert error["details"]["reason"] == "manifest_batch_writer_not_allowed"

    # 超过 100 条直接 422：批量上限是协议约定，超限不能静默截断。
    too_many = [
        _manifest_payload(f"manifest_batch_over_{index}") for index in range(101)
    ]
    over = client.post(
        "/v1/manifests/batch",
        json={"records": too_many},
        headers=FULL_HEADERS,
    )
    assert over.status_code == 422
    assert over.json()["error"]["code"] == "INVALID_REQUEST"


# -- CLI ---------------------------------------------------------------


def test_cli_compile_writes_profile(
    service_root: Path,
    config_dir: Path,
    tmp_path: Path,
) -> None:
    """cep compile 写出可读产物，并打印 spec_hash 与 ttl_seconds。"""

    out_dir = tmp_path / "profiles"
    env = dict(os.environ)
    env.pop("CEP_TOKEN_SECRET", None)

    completed = subprocess.run(
        [
            sys.executable,
            "-m",
            "cep",
            "compile",
            "--scene",
            SCENE,
            "--out",
            str(out_dir),
            "--config-dir",
            str(config_dir),
        ],
        cwd=str(service_root),
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )

    assert completed.returncode == 0, completed.stderr
    assert "spec_hash" in completed.stdout
    assert "sha256:" in completed.stdout
    assert "ttl_seconds" in completed.stdout

    target = out_dir / f"{SCENE}.json"
    assert target.is_file()
    text = target.read_text(encoding="utf-8")
    # 人类可读：缩进 2 且中文不转义。
    assert text.startswith("{\n  ")
    assert "timeliness-analysis" in text

    payload = json.loads(text)
    # 写出的文件必须能原样通过产物模型的校验：CLI 与接口共用同一个契约。
    revalidated = Profile.model_validate(payload)
    assert revalidated.profile_name == SCENE
    assert revalidated.fail_closed.on_critical_missing is True
    assert revalidated.spec_hash.startswith("sha256:")


# -- P2：Provider 接入通道 ----------------------------------------------
#
# 需求一：Provider 的真实供给方式是以 Skill、MCP 或 CLI 提供的访问能力。
# 因此 Profile 下发的不是「一个可以代取数的 HTTP 端点」，而是「怎么接」：
# tools[] 与 providers[] 都带 channel 与 channel_config，由运行时用宿主原生
# 能力直接接入。/v1/providers/{id}/read 只是本地 fixtures 的调试通道。
#
# 下面的用例直接吃真实配置（config/providers 的四份声明），只有两种取值需要
# 临时构造：把某个 Provider 改成 skill 通道（真实配置里只有 openviking 是
# skill，而它不带工具），以及构造一个 http 通道（真实配置里没有）。
# 构造用 model_copy，绕开声明模型的白名单校验，因此不依赖别人改配置。


def _real_declarations(config_dir: Path) -> dict[str, Any]:
    """按真实 config/providers 装载注册声明。"""

    return ProviderRegistry.from_config(config_dir).declarations


def _declaration_with_channel(
    declaration: Any,
    channel: str,
    channel_config: dict[str, Any],
) -> Any:
    """复制一份声明并替换接入通道，用于构造真实配置里没有的通道取值。"""

    return declaration.model_copy(
        update={"channel": channel, "channel_config": dict(channel_config)}
    )


def _compile_with(
    pipeline: ContextPipeline,
    declarations: Any,
    *,
    compiled_at: str = FIXED_COMPILED_AT,
) -> Profile:
    """按给定的 Provider 声明编译一份 Profile 产物。

    declarations 允许传映射，也允许直接传 ProviderRegistry：真实装配链上更自然
    的传法是后者，两种形态都必须能编译。
    """

    loaded = pipeline.registry.require_published(SCENE)
    return compile_profile(
        SCENE,
        loaded,
        pipeline.router.tool_catalog,
        pipeline.router.measure_catalog,
        prompt_catalog=pipeline.builder.prompt_catalog,
        rules=pipeline.rules,
        compiled_at=compiled_at,
        provider_declarations=declarations,
    )


def test_tools_channel_comes_from_provider_declaration(
    pipeline: ContextPipeline,
    config_dir: Path,
) -> None:
    """tools[] 的 channel 与 channel_config 来自 Provider 声明，不是硬编码 mcp。"""

    # 真实配置：三个业务 Provider 都是 mcp + stdio 启动描述。
    profile = _compile_with(pipeline, _real_declarations(config_dir))
    tools = {tool.name: tool for tool in profile.tools}

    assert {tool.channel for tool in profile.tools} == {"mcp"}
    assert tools["query_metric"].channel == "mcp"
    assert tools["query_metric"].channel_config["transport"] == "stdio"
    assert tools["query_metric"].channel_config["command"] == "node"
    assert tools["query_metric"].channel_config["args"] == ["mcp-server/src/server.js"]

    # 把 ontology 改成 skill 通道：若编译器把通道写死成 mcp，这里立刻失败。
    real = _real_declarations(config_dir)
    declarations = dict(real)
    declarations["ontology"] = _declaration_with_channel(
        real["ontology"],
        "skill",
        {"name": "cep-ontology", "path": "skills/cep-ontology/SKILL.md"},
    )
    overridden = _compile_with(pipeline, declarations)
    overridden_tools = {tool.name: tool for tool in overridden.tools}

    assert overridden_tools["query_ontology"].channel == "skill"
    assert overridden_tools["query_ontology"].channel_config["name"] == "cep-ontology"
    # 其它工具不受影响：每个工具按自己的 Provider 取通道。
    assert overridden_tools["query_metric"].channel == "mcp"


def test_channel_config_keeps_relative_paths_with_root_hint(
    pipeline: ContextPipeline,
    config_dir: Path,
) -> None:
    """相对路径保持相对并带 root_hint；只有绝对路径的配置不加 root_hint。"""

    profile = _compile_with(pipeline, _real_declarations(config_dir))
    tools = {tool.name: tool for tool in profile.tools}
    providers = {item.provider_id: item for item in profile.providers}

    # mcp 的启动脚本相对 cep 仓库根：原样保留，只补根提示。
    metric_config = tools["query_metric"].channel_config
    assert metric_config["args"] == ["mcp-server/src/server.js"]
    assert metric_config["root_hint"] == "cep"
    assert not metric_config["args"][0].startswith("/")

    # skill 的路径同样相对仓库根。
    memory_config = providers["openviking"].channel_config
    assert memory_config["path"] == "skills/cep-timeliness-analysis/SKILL.md"
    assert memory_config["root_hint"] == "cep"

    # 已经是绝对路径的配置：原样保留，且不凭空多出 root_hint。
    real = _real_declarations(config_dir)
    declarations = dict(real)
    declarations["rag"] = _declaration_with_channel(
        real["rag"],
        "mcp",
        {
            "transport": "stdio",
            "command": "node",
            "args": ["/opt/cep/mcp-server/src/server.js"],
        },
    )
    absolute = _compile_with(pipeline, declarations)
    absolute_tools = {tool.name: tool for tool in absolute.tools}
    absolute_config = absolute_tools["search_kb"].channel_config
    assert absolute_config["args"] == ["/opt/cep/mcp-server/src/server.js"]
    assert "root_hint" not in absolute_config


def test_providers_view_lists_mcp_providers_with_purposes(
    pipeline: ContextPipeline,
    config_dir: Path,
) -> None:
    """providers 列表包含三个 mcp Provider，用途与权威性取自声明。"""

    profile = _compile_with(pipeline, _real_declarations(config_dir))
    providers = {item.provider_id: item for item in profile.providers}

    for provider_id in ("metric_platform", "ontology", "rag"):
        assert providers[provider_id].channel == "mcp"
        assert providers[provider_id].purposes

    assert providers["metric_platform"].purposes == ["metric_definitions"]
    assert providers["ontology"].purposes == ["business_semantics"]
    assert providers["rag"].purposes == ["historical_cases_and_sop"]

    # 权威性与权限模式来自真实注册声明（枚举已转成可直接比较的字符串）。
    assert providers["metric_platform"].authority == "authoritative"
    assert providers["rag"].authority == "official"
    assert providers["metric_platform"].acl_mode == "provider_side"

    # 顺序只由配置决定：按 provider_id 升序。
    assert [item.provider_id for item in profile.providers] == sorted(providers)


def test_memory_provider_has_no_tool_but_appears_in_providers(
    pipeline: ContextPipeline,
    config_dir: Path,
) -> None:
    """openviking 出现在 providers 里且 purposes 为 relevant_memory，但不在 tools[]。"""

    profile = _compile_with(pipeline, _real_declarations(config_dir))
    providers = {item.provider_id: item for item in profile.providers}
    tool_names = {tool.name for tool in profile.tools}

    assert "openviking" in providers
    assert providers["openviking"].purposes == ["relevant_memory"]
    # 真实配置里记忆来源走 Skill 通道，但记忆检索不暴露给 Agent 自行调用。
    assert providers["openviking"].channel == "skill"

    assert "openviking" not in tool_names
    assert tool_names == {"query_metric", "query_ontology", "search_kb"}


def test_debug_endpoint_absent_when_all_channels_native(
    pipeline: ContextPipeline,
    config_dir: Path,
) -> None:
    """全部 Provider 都是 mcp 或 skill 时，调试通道为空。"""

    profile = _compile_with(pipeline, _real_declarations(config_dir))

    assert {item.channel for item in profile.providers} == {"mcp", "skill"}
    assert profile.debug_fetch_endpoint is None


def test_debug_endpoint_present_for_http_channel(
    pipeline: ContextPipeline,
    config_dir: Path,
) -> None:
    """存在只能经 CEP 代理的 http 通道时，调试通道被填上该 Provider 的地址。"""

    real = _real_declarations(config_dir)
    declarations = dict(real)
    # 构造一个只能经 CEP 代理读取的 Provider（本地 fixtures 调试场景）。
    declarations["metric_platform"] = _declaration_with_channel(
        real["metric_platform"], "http", {}
    )

    profile = _compile_with(pipeline, declarations)
    tools = {tool.name: tool for tool in profile.tools}

    assert tools["query_metric"].channel == "http"
    # http 通道不需要接入参数：数据由 CEP 代取。
    assert tools["query_metric"].channel_config == {}
    assert profile.debug_fetch_endpoint == "/v1/providers/metric_platform/read"
    # 非 http 通道的 Provider 不出现在调试通道里。
    assert "ontology" not in profile.debug_fetch_endpoint
    assert "rag" not in profile.debug_fetch_endpoint


def test_channel_fields_are_deterministic(
    pipeline: ContextPipeline,
    config_dir: Path,
) -> None:
    """同一 Spec 加同一份声明编译两次，含新字段的产物字节一致。"""

    declarations = _real_declarations(config_dir)
    first = _compile_with(pipeline, declarations)
    second = _compile_with(pipeline, declarations)

    first_payload = json.dumps(
        first.model_dump(mode="json"), ensure_ascii=False, sort_keys=True
    )
    second_payload = json.dumps(
        second.model_dump(mode="json"), ensure_ascii=False, sort_keys=True
    )
    assert first_payload == second_payload

    raw = first.model_dump(mode="json")
    # 新字段确实进了产物，避免「确定性」只是因为字段被静默丢掉。
    assert [item["provider_id"] for item in raw["providers"]] == [
        "metric_platform",
        "ontology",
        "openviking",
        "rag",
    ]
    assert raw["providers"][0]["channel"] == "mcp"
    assert raw["providers"][0]["channel_config"]["root_hint"] == "cep"
    assert raw["providers"][2]["channel"] == "skill"
    assert raw["debug_fetch_endpoint"] is None

    # 产物不变量：非 http 通道一定带非空接入参数。
    for tool in raw["tools"]:
        assert tool["channel"] in {"mcp", "skill", "cli", "http"}
        if tool["channel"] != "http":
            assert tool["channel_config"]

    # 序列化再装载必须仍然通过：产物本身就是契约。
    revalidated = Profile.model_validate(raw)
    assert revalidated.model_dump(mode="json") == raw

    # 产物不得与已装载的声明共享可变结构：改一份产物不能改到下一次编译。
    metric_tool = next(tool for tool in first.tools if tool.name == "query_metric")
    metric_tool.channel_config["args"].append("tampered.js")
    third = _compile_with(pipeline, declarations)
    third_metric = next(tool for tool in third.tools if tool.name == "query_metric")
    assert third_metric.channel_config["args"] == ["mcp-server/src/server.js"]


def test_compile_without_declarations_falls_back_to_proxy_channel(
    pipeline: ContextPipeline,
    config_dir: Path,
) -> None:
    """不传 Provider 声明时回落到 http（改造前唯一可用的通路）。

    向后兼容的含义是「不传声明的旧调用方照常编译，且产物对既有字段的描述不变」：
    通道回落成 http 描述的是改造前唯一确定的取数通路（经 CEP 代理），
    而不是虚构一个宿主能直接挂载的 MCP server。
    """

    profile = _compile(pipeline)

    assert {item.channel for item in profile.providers} == {"http"}
    assert {tool.channel for tool in profile.tools} == {"http"}
    assert all(tool.channel_config == {} for tool in profile.tools)
    assert all(item.channel_config == {} for item in profile.providers)
    # 没有原生通道可用时，调试通道就是唯一通路，必须显式给出。
    assert profile.debug_fetch_endpoint == "/v1/providers/metric_platform/read"

    # 既有字段与传声明时完全一致：通道只影响新字段。
    with_declarations = _compile_with(
        pipeline, ProviderRegistry.from_config(config_dir)
    )
    assert [tool.name for tool in with_declarations.tools] == [
        tool.name for tool in profile.tools
    ]
    assert [tool.constraints for tool in with_declarations.tools] == [
        tool.constraints for tool in profile.tools
    ]
    assert profile.spec_hash == with_declarations.spec_hash

    # 产物再装载仍然通过（http 通道豁免「必须带接入参数」）。
    assert Profile.model_validate(profile.model_dump(mode="json")) == profile


def test_compile_accepts_declaration_registry_directly(
    pipeline: ContextPipeline,
    config_dir: Path,
) -> None:
    """允许直接传 Provider 注册表：装配链上不必先自己取一遍 declarations。

    真实链路（HTTP 端点、cep compile）手里拿到的就是注册表对象，要求调用方先
    调用一次 declarations 再传，等于把「怎么装载」的知识漏到每个调用点。
    """

    registry = ProviderRegistry.from_config(config_dir)
    profile = _compile_with(pipeline, registry)

    channels = {item.provider_id: item.channel for item in profile.providers}
    assert channels == {
        "metric_platform": "mcp",
        "ontology": "mcp",
        "openviking": "skill",
        "rag": "mcp",
    }
    providers = {item.provider_id: item for item in profile.providers}
    assert providers["metric_platform"].authority == "authoritative"
    assert providers["metric_platform"].acl_mode == "provider_side"
    assert providers["openviking"].authority == "official"
    assert providers["openviking"].channel_config["name"] == "cep-timeliness-analysis"


def test_profile_tool_channel_validation() -> None:
    """ProfileTool 的通道校验：缺省可用、词表受限、非 http 必须带接入参数。"""

    # 不写 channel 时走缺省 mcp，channel_config 缺省为空：历史构造方式必须可用。
    default_tool = ProfileTool(name="query_metric", description="查询指标", constraints={"a": 1})
    assert default_tool.channel == "mcp"
    assert default_tool.channel_config == {}

    # 显式写非 http 通道却不给接入描述：运行时接不上，必须拒绝。
    with pytest.raises(ValueError) as blank:
        ProfileTool(
            name="query_metric",
            description="查询指标",
            constraints={"a": 1},
            channel="mcp",
        )
    assert "channel_config 不能为空" in str(blank.value)

    # 词表外取值：报错必须列出允许取值，便于直接改配置。
    with pytest.raises(ValueError) as illegal:
        ProfileTool(
            name="query_metric",
            description="查询指标",
            constraints={"a": 1},
            channel="grpc",
            channel_config={"endpoint": "x"},
        )
    assert "mcp" in str(illegal.value) and "http" in str(illegal.value)

    # http 通道允许空接入参数：数据由 CEP 代取。
    http_tool = ProfileTool(
        name="query_metric",
        description="查询指标",
        constraints={"a": 1},
        channel="http",
    )
    assert http_tool.channel_config == {}


def test_profile_provider_channel_validation() -> None:
    """ProfileProvider 与 ProfileTool 共享同一套通道校验。"""

    default_provider = ProfileProvider(provider_id="rag", purposes=["historical_cases_and_sop"])
    assert default_provider.channel == "mcp"

    with pytest.raises(ValueError) as blank:
        ProfileProvider(provider_id="rag", channel="skill")
    assert "channel_config 不能为空" in str(blank.value)

    with pytest.raises(ValueError):
        ProfileProvider(provider_id="rag", channel="sse", channel_config={"url": "x"})

    http_provider = ProfileProvider(provider_id="rag", channel="http")
    assert http_provider.channel_config == {}


# -- 接线：接口与 CLI 必须真实带上接入通道 ------------------------------
#
# 编译器支持通道只是前提，产物要真的从接口与 CLI 下发才有意义。
# 这两条用例专门盯接线：少传一次 provider_declarations，产物就会把所有
# Provider 标成「只能经 CEP 代理取数」，而单测里的编译用例仍然全绿。


def test_get_profile_carries_provider_channels(client: TestClient) -> None:
    """GET /v1/profiles/{name} 下发的产物带真实接入通道，不是回落值。"""

    response = client.get(f"/v1/profiles/{SCENE}", headers=FULL_HEADERS)
    assert response.status_code == 200, response.text
    payload = response.json()

    providers = {item["provider_id"]: item for item in payload["providers"]}
    assert providers["metric_platform"]["channel"] == "mcp"
    assert providers["metric_platform"]["channel_config"]["command"] == "node"
    assert providers["metric_platform"]["channel_config"]["root_hint"] == "cep"
    assert providers["openviking"]["channel"] == "skill"
    assert providers["openviking"]["channel_config"]["name"] == "cep-timeliness-analysis"

    tools = {item["name"]: item for item in payload["tools"]}
    assert tools["query_metric"]["channel"] == "mcp"
    assert tools["query_ontology"]["channel"] == "mcp"
    assert tools["search_kb"]["channel"] == "mcp"

    # 全部 Provider 都有原生接入方式时，调试通道必须为空。
    assert payload["debug_fetch_endpoint"] is None
    # 相对路径原样下发，根提示随行：绝对路径在别的机器上必然错。
    assert tools["query_metric"]["channel_config"]["args"] == ["mcp-server/src/server.js"]


def test_cli_compile_carries_provider_channels(
    service_root: Path,
    config_dir: Path,
    tmp_path: Path,
) -> None:
    """cep compile 写出的产物同样带接入通道（CLI 与接口同源）。"""

    out_dir = tmp_path / "profiles-channel"
    env = dict(os.environ)
    env.pop("CEP_TOKEN_SECRET", None)

    completed = subprocess.run(
        [
            sys.executable,
            "-m",
            "cep",
            "compile",
            "--scene",
            SCENE,
            "--out",
            str(out_dir),
            "--config-dir",
            str(config_dir),
        ],
        cwd=str(service_root),
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )

    assert completed.returncode == 0, completed.stderr
    payload = json.loads((out_dir / f"{SCENE}.json").read_text(encoding="utf-8"))

    providers = {item["provider_id"]: item for item in payload["providers"]}
    assert {item["channel"] for item in payload["providers"]} == {"mcp", "skill"}
    assert providers["ontology"]["channel"] == "mcp"
    assert providers["ontology"]["channel_config"]["transport"] == "stdio"
    assert providers["openviking"]["channel_config"]["path"] == (
        "skills/cep-timeliness-analysis/SKILL.md"
    )
    assert payload["debug_fetch_endpoint"] is None
