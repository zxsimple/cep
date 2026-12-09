"""cep.core 的单元测试：ULID 标识符、统一错误码表、业务异常与 JSONL 账本。

覆盖范围对应 W1 交付物的核心基础层：
    - ULID 的长度、字符集与唯一性；
    - ERROR_SPECS 必须一条不漏地覆盖 PRD 7.4 的十个错误码，且两列布尔值与
      PRD 表格一致（这是调用方决定重试与降级策略的唯一依据，写错会直接
      导致该阻断的故障被静默降级）；
    - CEPError 的字符串格式与 details 透传语义；
    - 追加式 JSONL 账本的写入、往返读取、只增不改与坏行定位。

约定：注释与断言信息使用中文，标识符使用英文。
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from cep.core import (
    CEPError,
    CEPErrorCode,
    ERROR_SPECS,
    ULID_LENGTH,
    append_jsonl,
    error_spec,
    new_ulid,
    read_jsonl,
)

#: Crockford Base32 字符集：去掉了 I、L、O、U 四个易混淆字符。
CROCKFORD_BASE32: str = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

#: ULID 的合法字符集正则。显式展开而不是用 re.escape 拼装，
#: 是为了让「不含 I、L、O、U」这一约定在测试里可读。
ULID_PATTERN: re.Pattern[str] = re.compile(r"^[0-9A-HJKMNP-TV-Z]{26}$")

#: 容易与数字混淆、必须被排除的四个字符。
AMBIGUOUS_CHARS: frozenset[str] = frozenset("ILOU")

#: PRD 7.4 节「统一错误码」的完整取值表：错误码 -> （是否可重试，是否允许继续分析）。
#:
#: 逐条对照 PRD 表格的两列语义：
#:   - AUTH_INVALID：重新认证后可再次发起，但不允许带着未验证身份继续分析。
#:   - PERMISSION_DENIED：权限未变更前重试无意义，且受限部分不得泄露。
#:   - SPEC_VERSION_INVALID：配置修复后才可装载，失败即准入拒绝。
#:   - CRITICAL_CONTEXT_MISSING：来源补齐后可重试，但不得依赖缺失项继续。
#:   - METRIC_DEFINITION_CONFLICT：需业务裁决，裁决前不得静默继续。
#:   - PROVIDER_TIMEOUT：可有限重试，且仅非关键源可降级继续。
#:   - PROVIDER_UNAVAILABLE：可退避重试，是否降级按 criticality 决定。
#:   - BUDGET_EXCEEDED：调整预算或范围后才可能通过，不得静默丢弃 critical。
#:   - RUNTIME_CONTRACT_MISMATCH：版本修复后才可接入，该 Runtime 不可正式接入。
#:   - UPSTREAM_CONTENT_TAINTED：来源处理后可重试，且不执行其中指令。
PRD_74_ERROR_TABLE: dict[CEPErrorCode, tuple[bool, bool]] = {
    CEPErrorCode.AUTH_INVALID: (True, False),
    CEPErrorCode.PERMISSION_DENIED: (False, False),
    CEPErrorCode.SPEC_VERSION_INVALID: (False, False),
    CEPErrorCode.CRITICAL_CONTEXT_MISSING: (True, False),
    CEPErrorCode.METRIC_DEFINITION_CONFLICT: (False, False),
    CEPErrorCode.PROVIDER_TIMEOUT: (True, True),
    CEPErrorCode.PROVIDER_UNAVAILABLE: (True, True),
    CEPErrorCode.BUDGET_EXCEEDED: (False, False),
    CEPErrorCode.RUNTIME_CONTRACT_MISMATCH: (False, False),
    CEPErrorCode.UPSTREAM_CONTENT_TAINTED: (True, False),
}


# ---------------------------------------------------------------------------
# ULID 标识符
# ---------------------------------------------------------------------------


def test_new_ulid_has_26_chars() -> None:
    """ULID 必须是 26 个字符（10 位时间戳加 16 位随机段）。"""

    value = new_ulid()

    assert isinstance(value, str)
    assert len(value) == ULID_LENGTH
    assert ULID_LENGTH == 26


def test_new_ulid_uses_crockford_base32_charset() -> None:
    """ULID 只能使用 Crockford Base32 字符集，且不含 I、L、O、U。"""

    for _ in range(200):
        value = new_ulid()

        assert ULID_PATTERN.fullmatch(value), f"ULID 含非法字符：{value}"
        assert not (set(value) & AMBIGUOUS_CHARS), f"ULID 含易混淆字符：{value}"
        assert set(value) <= set(CROCKFORD_BASE32), f"ULID 超出字符集：{value}"


def test_new_ulid_two_calls_differ() -> None:
    """连续两次生成必须不同：同毫秒内靠随机段递增保证唯一。"""

    first = new_ulid()
    second = new_ulid()

    assert first != second


def test_new_ulid_is_monotonic_in_process() -> None:
    """同进程内连续生成的 ULID 必须严格递增，才能直接作为账本排序键。"""

    values = [new_ulid() for _ in range(50)]

    assert values == sorted(values)
    assert len(set(values)) == len(values)


# ---------------------------------------------------------------------------
# PRD 7.4 统一错误码
# ---------------------------------------------------------------------------


def test_error_specs_cover_all_codes() -> None:
    """ERROR_SPECS 必须一条不多一条少地覆盖全部错误码。

    十个取自 PRD 7.4 的原始码表；SCENE_AMBIGUOUS 与 SCENE_UNRESOLVED 是
    场景解析专用追加码（W3 引入），把「该问用户」与「该修配置」分开：
    同为不可继续，但处置人不同，客户端据码就能决定是弹选择框还是报配置故障。
    """

    assert len(CEPErrorCode) == 12
    assert set(ERROR_SPECS) == set(CEPErrorCode)


def test_error_specs_are_self_consistent() -> None:
    """每条规格的 code 字段必须与字典键一致，且带有中文默认说明。"""

    for code, spec in ERROR_SPECS.items():
        assert spec.code is code, f"{code.value} 的 spec.code 与键不一致"
        assert spec.message.strip(), f"{code.value} 缺少默认说明"


@pytest.mark.parametrize(
    ("code", "expected"),
    sorted(PRD_74_ERROR_TABLE.items(), key=lambda item: item[0].value),
    ids=lambda value: value.value if isinstance(value, CEPErrorCode) else str(value),
)
def test_error_specs_match_prd_74(
    code: CEPErrorCode,
    expected: tuple[bool, bool],
) -> None:
    """retryable 与 allow_continue 两列必须与 PRD 7.4 表格逐条一致。"""

    retryable, allow_continue = expected
    spec = ERROR_SPECS[code]

    assert spec.retryable is retryable, f"{code.value} 的 retryable 与 PRD 7.4 不一致"
    assert (
        spec.allow_continue is allow_continue
    ), f"{code.value} 的 allow_continue 与 PRD 7.4 不一致"


def test_error_specs_allow_continue_only_for_transient_provider_failures() -> None:
    """允许继续分析的只应是非关键源可降级的瞬时故障，其余必须 Fail Closed。"""

    allowed = {
        code.value for code, spec in ERROR_SPECS.items() if spec.allow_continue
    }

    assert allowed == {"PROVIDER_TIMEOUT", "PROVIDER_UNAVAILABLE"}


def test_error_specs_retryable_never_implies_allow_continue() -> None:
    """两列语义相互独立：存在可重试但不允许继续的错误码。"""

    retryable_but_blocked = {
        code.value
        for code, spec in ERROR_SPECS.items()
        if spec.retryable and not spec.allow_continue
    }

    assert retryable_but_blocked == {
        "AUTH_INVALID",
        "CRITICAL_CONTEXT_MISSING",
        "UPSTREAM_CONTENT_TAINTED",
    }


def test_error_spec_lookup_accepts_enum_and_string() -> None:
    """error_spec 同时接受枚举与字符串取值，且返回同一份规格。"""

    expected = ERROR_SPECS[CEPErrorCode.PROVIDER_TIMEOUT]

    assert error_spec(CEPErrorCode.PROVIDER_TIMEOUT) is expected
    assert error_spec("PROVIDER_TIMEOUT") is expected


def test_error_spec_unknown_code_raises() -> None:
    """未知错误码必须立即报错，而不是静默降级成某个默认规格。

    注意：CEPErrorCode 继承 str 枚举，未知取值在构造函数处即抛 ValueError，
    因此这里按实际行为断言 ValueError（而不是文档里写的 KeyError）。
    """

    with pytest.raises(ValueError):
        error_spec("NOT_A_REAL_ERROR_CODE")


# ---------------------------------------------------------------------------
# CEPError 业务异常
# ---------------------------------------------------------------------------


def test_cep_error_str_format() -> None:
    """str 格式固定为左方括号错误码右方括号加空格加说明。"""

    error = CEPError(CEPErrorCode.PROVIDER_TIMEOUT, "指标平台取数超时")

    assert str(error) == "[PROVIDER_TIMEOUT] 指标平台取数超时"
    assert error.args == ("指标平台取数超时",)


def test_cep_error_defaults_to_spec_message() -> None:
    """未显式传说明时沿用 ErrorSpec 的默认中文说明。"""

    error = CEPError("PERMISSION_DENIED")

    assert error.code is CEPErrorCode.PERMISSION_DENIED
    assert error.message == ERROR_SPECS[CEPErrorCode.PERMISSION_DENIED].message
    assert error.retryable is False
    assert error.allow_continue is False


def test_cep_error_details_passthrough() -> None:
    """details 必须原样透传，并出现在 to_dict 的可序列化结果里。"""

    details = {"trace_id": "01J8Z0M4R7", "provider": "metric_platform"}

    error = CEPError(
        CEPErrorCode.PROVIDER_UNAVAILABLE,
        "指标平台不可用",
        details=details,
    )

    assert error.details == details

    # 传入的字典必须被复制：调用方后续修改不得影响异常内部状态。
    details["trace_id"] = "被篡改"
    assert error.details["trace_id"] == "01J8Z0M4R7"

    payload = error.to_dict()
    assert payload == {
        "code": "PROVIDER_UNAVAILABLE",
        "message": "指标平台不可用",
        "retryable": True,
        "allow_continue": True,
        "details": {"trace_id": "01J8Z0M4R7", "provider": "metric_platform"},
    }


def test_cep_error_details_defaults_to_empty_dict() -> None:
    """未传 details 时必须是空字典而不是 None，便于调用方直接取值。"""

    error = CEPError(CEPErrorCode.BUDGET_EXCEEDED)

    assert error.details == {}
    assert error.to_dict()["details"] == {}


# ---------------------------------------------------------------------------
# 追加式 JSONL 账本
# ---------------------------------------------------------------------------


def test_append_and_read_jsonl_roundtrip(tmp_path: Path) -> None:
    """写入后再读回，记录必须完全一致（含中文原样落盘）。"""

    ledger = tmp_path / "manifests" / "2026-12-07.jsonl"
    record = {
        "trace_id": new_ulid(),
        "scene": "时效分析",
        "budget": {"max_input": 12000, "output_reserve": 3000},
        "sources": ["metric_platform", "ontology"],
    }

    written = append_jsonl(ledger, record)

    assert ledger.is_file()
    assert written > 0
    assert list(read_jsonl(ledger)) == [record]


def test_append_jsonl_returns_utf8_byte_count(tmp_path: Path) -> None:
    """返回值是本次写入的 UTF-8 字节数（含行尾换行符）。"""

    ledger = tmp_path / "ledger.jsonl"
    record = {"scene": "时效分析"}

    written = append_jsonl(ledger, record)

    expected_line = (
        json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n"
    )
    assert written == len(expected_line.encode("utf-8"))
    assert ledger.read_text(encoding="utf-8") == expected_line


def test_append_jsonl_appends_without_overwriting(tmp_path: Path) -> None:
    """账本只增不改：连续写两次必须读回两条，而不是只剩最后一条。"""

    ledger = tmp_path / "ledger.jsonl"
    first = {"seq": 1, "scene": "时效分析"}
    second = {"seq": 2, "scene": "时效分析"}

    append_jsonl(ledger, first)
    append_jsonl(ledger, second)

    records = list(read_jsonl(ledger))

    assert len(records) == 2
    assert records == [first, second]
    assert len(ledger.read_text(encoding="utf-8").splitlines()) == 2


def test_append_jsonl_creates_parent_dirs(tmp_path: Path) -> None:
    """父目录不存在时必须自动创建，而不是抛 FileNotFoundError。"""

    ledger = tmp_path / "var" / "manifests" / "2026" / "12" / "07.jsonl"

    append_jsonl(ledger, {"seq": 1})

    assert ledger.is_file()


def test_read_jsonl_skips_blank_lines(tmp_path: Path) -> None:
    """空行必须被跳过，不参与解析。"""

    ledger = tmp_path / "ledger.jsonl"
    ledger.write_text(
        '\n{"seq": 1}\n\n{"seq": 2}\n\n',
        encoding="utf-8",
    )

    assert [item["seq"] for item in read_jsonl(ledger)] == [1, 2]


def test_read_jsonl_bad_line_raises_value_error_with_lineno(tmp_path: Path) -> None:
    """坏行必须抛 ValueError，且信息里带行号与文件路径，便于定位修复。"""

    ledger = tmp_path / "ledger.jsonl"
    # 第二行的对象带尾随逗号，不是合法 JSON。
    ledger.write_text('{"seq": 1}\n{"seq": 2,}\n', encoding="utf-8")

    with pytest.raises(ValueError) as excinfo:
        list(read_jsonl(ledger))

    message = str(excinfo.value)

    assert "第 2 行" in message
    assert str(ledger) in message
    assert "JSONL 解析失败" in message


def test_read_jsonl_reports_first_bad_line_only(tmp_path: Path) -> None:
    """遇到坏行即中止读取，不静默跳过（账本损坏必须显式暴露）。"""

    ledger = tmp_path / "ledger.jsonl"
    ledger.write_text(
        '{"seq": 1}\nnot-json-at-all\n{"seq": 3}\n',
        encoding="utf-8",
    )

    collected: list[dict] = []
    with pytest.raises(ValueError):
        for item in read_jsonl(ledger):
            collected.append(item)

    assert collected == [{"seq": 1}]


def test_read_jsonl_missing_file_raises_file_not_found(tmp_path: Path) -> None:
    """文件不存在时抛 FileNotFoundError，而不是静默返回空序列。"""

    with pytest.raises(FileNotFoundError):
        list(read_jsonl(tmp_path / "missing.jsonl"))
