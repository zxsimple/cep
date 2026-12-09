"""cep.manifest 的独立单元测试：追加式落盘、回写事件合并与账本检索。

本文件补齐 W3 评审 G2 指出的空白：Manifest 两层（写入与读取）此前没有独立
用例，只被 HTTP 用例间接覆盖，且从未断言过「主记录行一个字节都不改」这条
核心语义。全部用例都在 tmp_path 下真跑真实文件 IO，不写仓库的 var/ 目录，
也不 mock 落盘与扫描。

覆盖口径：
    - 写入：日期分目录、纯追加、同一记录重复追加、时间戳按统一时区换算日期；
    - 回写：运行时用量以事件追加，主记录行不变，读取视图合并出用量；
    - 契约：记录不接受自算用量字段，outcome 与 error 必须自洽；
    - 检索：按场景与结果过滤、未知标识、路径穿越、重复主记录的一致性判定。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

import json
from datetime import date
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from cep.manifest import (
    BudgetDeclaredRecord,
    ManifestError,
    ManifestReader,
    ManifestRecord,
    ManifestWriter,
    RuntimeUsage,
    content_digest,
    local_date_of,
)

#: 固定时间戳，避免用例结果随运行当天漂移。
TS_0304_0900: str = "2026-03-04T09:00:00+08:00"

#: 关联的上下文包标识，用例里只需稳定，不需要真实 ULID。
BUNDLE_ID: str = "01JBUNDLE0000000000000000AA"


def _payload(
    manifest_id: str,
    *,
    profile: str = "timeliness-analysis",
    outcome: str = "success",
    error: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """拼出一条完整记录的字段集合，不含 hash 与 ts。

    必须显式写全所有字段：content_digest 按传入字典计算摘要，而
    ManifestRecord 还会用默认值补齐未传字段，少写一项就会让摘要与落盘内容
    对不上，verify_digest 恒为假。这里刻意与 builder.build_record 的字段集合
    保持一致。
    """

    return {
        "manifest_id": manifest_id,
        "bundle_id": BUNDLE_ID,
        "spec_version": "timeliness-analysis/v1.0.0",
        "profile": profile,
        "principal_ref": "sub:u-chenxf@sf",
        "resolved_by": "exact",
        "preloaded": [
            {
                "section": "semantics",
                "source": "spec://timeliness-analysis@1.0.0#stable",
                "reason": "stable",
            }
        ],
        "tools_supplied": [
            {
                "name": "query_metric",
                "constraints": {"measure": "转运时效"},
                "authz": {"scope": "metric:read:sc", "readonly": True},
            }
        ],
        "decisions": {"route": "deterministic", "degraded": []},
        "conflicts": [],
        "dropped": [],
        "budget_declared": BudgetDeclaredRecord(
            max_input=12000,
            output_reserve=2000,
            degrade_order=["rag"],
        ).model_dump(mode="json"),
        "runtime_usage": None,
        # 必须写浮点字面量：LatencyMs 的字段是 float，模型里 1 会归一化成 1.0。
        # 这里若写 int，content_digest 的对原始 Mapping 算出的是 "1"，
        # 而 verify_digest 走 model_dump 得到的是 "1.0"，两边摘要永远对不上。
        "latency_ms": {"resolve": 1.0, "route": 2.0, "build": 3.0, "total": 6.0},
        "outcome": outcome,
        "error": error,
    }


def _record(manifest_id: str, *, ts: str = TS_0304_0900, **overrides: Any) -> ManifestRecord:
    """按 payload 计算摘要与时间戳，构造一条可通过全部校验的记录。"""

    payload = _payload(manifest_id, **overrides)
    return ManifestRecord(**payload, hash=content_digest(payload), ts=ts)


def _lines(path: Path) -> list[str]:
    """读取账本文件的全部非空行。"""

    return [line for line in path.read_text(encoding="utf-8").splitlines() if line]


def _error_text(exc: ValidationError) -> str:
    """把 pydantic 校验错误摊平成文本，供断言检查其中的中文说明。"""

    return "\n".join(str(item.get("msg", "")) for item in exc.errors())


# -- 写入 -----------------------------------------------------------------


def test_append_creates_dated_path(tmp_path: Path) -> None:
    """落盘路径为 根目录/YYYY-MM-DD/标识.jsonl，且内容恰为一行。

    日期目录取记录自身时间戳而不是写盘当天：补录历史记录时，文件所在目录
    必须与记录发生的那一天一致，否则按日检索会漏。
    """

    writer = ManifestWriter(tmp_path / "manifests")
    record = _record("01JAPPEND0000000000000001")

    path = writer.append(record)

    assert path.exists()
    assert path.parent.name == "2026-03-04"
    assert path.parent.parent == writer.root
    assert path.name == "01JAPPEND0000000000000001.jsonl"
    lines = _lines(path)
    assert len(lines) == 1
    assert lines[0] == record.to_jsonl_line()
    assert json.loads(lines[0])["manifest_id"] == record.manifest_id


def test_append_uses_record_date_in_manifest_timezone(tmp_path: Path) -> None:
    """时间戳先换算到统一时区再取日期，跨零点不能落到前一天。"""

    writer = ManifestWriter(tmp_path / "manifests")
    record = _record("01JTZONE00000000000000001", ts="2026-03-04T20:30:00+00:00")

    path = writer.append(record)

    assert local_date_of(record.ts) == date(2026, 3, 5)
    assert path.parent.name == "2026-03-05"
    assert "2026-03-04" not in path.parts


def test_append_is_purely_additive(tmp_path: Path) -> None:
    """同一记录 append 两次得到两行，第一行字节完全不变。

    账本只追加不覆盖：任何后到信息都以新行表达，已有行永不重写。这里用
    字节前缀比较，而不是只比行数，确保第二次写入没有改动已有内容。
    """

    writer = ManifestWriter(tmp_path / "manifests")
    record = _record("01JADDITIVE000000000000001")

    path = writer.append(record)
    first_bytes = path.read_bytes()
    writer.append(record)
    after_bytes = path.read_bytes()

    assert after_bytes.startswith(first_bytes)
    lines = _lines(path)
    assert len(lines) == 2
    assert lines[0] == lines[1] == record.to_jsonl_line()
    assert ManifestRecord.from_jsonl_line(lines[0]).verify_digest() is True


def test_roundtrip_preserves_fields(tmp_path: Path) -> None:
    """写后读回的 model_dump 与写入时完全一致，摘要仍可校验。"""

    writer = ManifestWriter(tmp_path / "manifests")
    reader = ManifestReader(tmp_path / "manifests")
    record = _record("01JROUNDTRIP00000000000001")

    writer.append(record)
    loaded = reader.get(record.manifest_id)

    assert loaded.model_dump(mode="json") == record.model_dump(mode="json")
    assert loaded.ts == record.ts
    assert loaded.manifest_id == record.manifest_id
    assert loaded.profile == record.profile
    assert loaded.runtime_usage is None
    assert loaded.verify_digest() is True


# -- 回写 -----------------------------------------------------------------


def test_attach_runtime_usage_appends_event(tmp_path: Path) -> None:
    """用量回写追加一条事件行，主记录行不变，读取视图合并出实测用量。"""

    writer = ManifestWriter(tmp_path / "manifests")
    reader = ManifestReader(tmp_path / "manifests")
    record = _record("01JUSAGE000000000000000001")
    path = writer.append(record)
    main_line = _lines(path)[0]

    usage = RuntimeUsage(
        input_tokens=1842,
        source="model_gateway",
        measured_by="claude-agent-sdk",
    )
    event_path = writer.attach_runtime_usage(record.manifest_id, usage)

    assert event_path == path
    lines = _lines(path)
    assert len(lines) == 2
    assert lines[0] == main_line
    # 主记录行本身仍能通过摘要校验，证明回写没有改动历史行。
    assert ManifestRecord.from_jsonl_line(lines[0]).verify_digest() is True

    event = json.loads(lines[1])
    assert event["event"] == "runtime_usage"
    assert event["manifest_id"] == record.manifest_id
    assert event["runtime_usage"]["input_tokens"] == 1842
    assert event["runtime_usage"]["source"] == "model_gateway"

    view = reader.get(record.manifest_id)
    assert view.runtime_usage is not None
    assert view.runtime_usage.input_tokens == 1842
    assert view.runtime_usage.measured_by == "claude-agent-sdk"
    # 视图的 hash 仍是主记录落盘时的摘要：摘要不覆盖回写结果。
    assert view.hash == record.hash


def test_attach_runtime_usage_unknown_id_raises(tmp_path: Path) -> None:
    """回写到不存在的主记录必须报错，不能凭空造出一条无主事件。"""

    writer = ManifestWriter(tmp_path / "manifests")
    usage = RuntimeUsage(input_tokens=10, source="model_gateway", measured_by="sdk")

    with pytest.raises(ManifestError) as caught:
        writer.attach_runtime_usage("01JMISSING00000000000000001", usage)

    message = str(caught.value)
    assert "回写失败" in message
    assert "找不到该记录的文本" in message
    assert caught.value.manifest_id == "01JMISSING00000000000000001"


# -- 记录契约 -------------------------------------------------------------


@pytest.mark.parametrize(
    "field_name",
    ["estimated_tokens", "token_count", "usage", "char_count"],
)
def test_manifest_record_rejects_token_fields(field_name: str) -> None:
    """记录不接受 CEP 自算的用量字段，并说明该由谁回写。"""

    payload = _payload("01JTOKENFIELD0000000000001")
    payload[field_name] = 128

    with pytest.raises(ValidationError) as caught:
        ManifestRecord(
            **payload,
            hash=content_digest(_payload("01JTOKENFIELD0000000000001")),
            ts=TS_0304_0900,
        )

    message = _error_text(caught.value)
    assert "不接受与 token 用量相关的字段" in message
    assert field_name in message
    assert "Engine 不自算 token" in message


def test_manifest_record_requires_error_when_blocked() -> None:
    """outcome 为 blocked 时必须提供 error，否则审计无法回答为什么没产出。"""

    with pytest.raises(ValidationError) as caught:
        _record("01JBLOCKED000000000000001", outcome="blocked")

    message = _error_text(caught.value)
    assert "outcome 为 blocked 时必须提供 error" in message
    assert "审计时无法回答" in message


def test_manifest_record_rejects_error_when_success() -> None:
    """outcome 为 success 时不允许携带 error，避免同一次组装给出两种结论。"""

    with pytest.raises(ValidationError) as caught:
        _record(
            "01JSUCCESSERR0000000000001",
            outcome="success",
            error={"code": "PERMISSION_DENIED", "message": "示例拦截原因"},
        )

    message = _error_text(caught.value)
    assert "outcome 为 success 时不允许携带 error" in message
    assert "两种结论" in message


# -- 检索 -----------------------------------------------------------------


def test_reader_list_filters_by_profile_and_outcome(tmp_path: Path) -> None:
    """列表按场景与结果过滤，按时间倒序返回，并守住 limit 的边界语义。"""

    writer = ManifestWriter(tmp_path / "manifests")
    reader = ManifestReader(tmp_path / "manifests")
    records = [
        _record("01JLIST000000000000000001", ts="2026-03-04T09:00:00+08:00"),
        _record(
            "01JLIST000000000000000002",
            profile="timeliness-analysis",
            outcome="degraded",
            ts="2026-03-04T10:00:00+08:00",
        ),
        _record(
            "01JLIST000000000000000003",
            profile="anomaly-analysis",
            ts="2026-03-05T09:00:00+08:00",
        ),
        _record(
            "01JLIST000000000000000004",
            profile="anomaly-analysis",
            outcome="blocked",
            error={"code": "CRITICAL_CONTEXT_MISSING", "message": "示例拦截原因"},
            ts="2026-03-05T10:00:00+08:00",
        ),
    ]
    for record in records:
        writer.append(record)

    timeliness = reader.list(profile="timeliness-analysis")
    assert {item.manifest_id for item in timeliness} == {
        "01JLIST000000000000000001",
        "01JLIST000000000000000002",
    }
    assert all(item.profile == "timeliness-analysis" for item in timeliness)

    blocked = reader.list(outcome="blocked")
    assert [item.manifest_id for item in blocked] == ["01JLIST000000000000000004"]
    assert blocked[0].error is not None

    combined = reader.list(profile="anomaly-analysis", outcome="success")
    assert [item.manifest_id for item in combined] == ["01JLIST000000000000000003"]

    newest_first = [item.manifest_id for item in reader.list(limit=10)]
    assert newest_first == [
        "01JLIST000000000000000004",
        "01JLIST000000000000000003",
        "01JLIST000000000000000002",
        "01JLIST000000000000000001",
    ]

    assert reader.list(limit=0) == []
    with pytest.raises(ValueError) as caught:
        reader.list(limit=-1)
    assert "limit 不能为负数" in str(caught.value)


def test_reader_get_unknown_raises(tmp_path: Path) -> None:
    """读取不存在的标识必须报错，说明账本里没有该记录。"""

    reader = ManifestReader(tmp_path / "manifests")

    with pytest.raises(ManifestError) as caught:
        reader.get("01JNOTEXIST000000000000001")

    message = str(caught.value)
    assert "读取失败：账本里没有该标识的记录" in message
    assert caught.value.manifest_id == "01JNOTEXIST000000000000001"
    assert reader.has("01JNOTEXIST000000000000001") is False


@pytest.mark.parametrize("evil_id", ["../escape", "2026-03-04/../../../escape", ".."])
def test_reader_rejects_path_traversal(tmp_path: Path, evil_id: str) -> None:
    """标识即文件名，含上跳片段或路径分隔符的标识必须被拒绝。

    若不拦截，get 会按拼出来的路径去读账本根目录之外的文件。
    """

    reader = ManifestReader(tmp_path / "manifests")

    with pytest.raises(ManifestError) as caught:
        reader.get(evil_id)

    message = str(caught.value)
    assert "读取失败：manifest_id 不合法" in message
    assert "上跳片段" in message
    assert caught.value.manifest_id == evil_id
    # 纯查询语义的前置判断同样不认这种标识。
    assert reader.has(evil_id) is False


def test_reader_tolerates_duplicate_identical_main_records(tmp_path: Path) -> None:
    """同一标识的重复主记录只要内容一致，读取视为同一事实。"""

    writer = ManifestWriter(tmp_path / "manifests")
    reader = ManifestReader(tmp_path / "manifests")
    record = _record("01JDUPLICATE00000000000001")

    writer.append(record)
    writer.append(record)

    loaded = reader.get(record.manifest_id)
    assert loaded.model_dump(mode="json") == record.model_dump(mode="json")
    assert loaded.verify_digest() is True


def test_reader_rejects_conflicting_duplicate_main_records(tmp_path: Path) -> None:
    """同一标识出现内容不同的多条主记录必须报错，不能静默挑一条。

    追加式账本里同一标识只允许一种事实；静默挑一条会让审计结论取决于读取
    顺序，比直接失败更危险。
    """

    writer = ManifestWriter(tmp_path / "manifests")
    reader = ManifestReader(tmp_path / "manifests")
    manifest_id = "01JCONFLICT000000000000001"

    writer.append(_record(manifest_id, profile="timeliness-analysis"))
    writer.append(_record(manifest_id, profile="anomaly-analysis"))

    with pytest.raises(ManifestError) as caught:
        reader.get(manifest_id)

    message = str(caught.value)
    assert "存在内容不同的多条主记录" in message
    assert "同一标识只允许一种事实" in message
    assert caught.value.manifest_id == manifest_id
