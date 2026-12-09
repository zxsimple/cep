"""CEP 基线评测的数据契约（cep.eval.models）。

本模块只定义「评测集长什么样」与「评测结果长什么样」，不含任何执行逻辑：

    评测集（EvalSuite）  是配置，随 Git 版本化，由 load_suite 从 YAML 装载；
    用例（EvalCase）     一条用例声明「什么条件下执行、期望什么结果」；
    结果（CaseResult）   一条用例的实际判定，含期望、实际与说明；
    运行（EvalRun）      一次评测的汇总，是账本里的一行。

三条设计约束：

    1. 期望与实测都必须落进结果。只记「通过或不通过」的评测无法回答「契约与
       实现到底差在哪里」，改起来只能靠猜；expected 与 actual 两个字段让差异
       本身成为可审计的事实。
    2. 汇总计数必须由结果推导。EvalRun 装载时会逐条核对 total、passed、failed、
       errors 与 results 是否一致，并强制 gate_passed 等于「failed 与 errors 均为
       零」。口径不一致的运行记录不允许进入账本，否则同一次评测会出现两种结论。
    3. 用例类型封闭。type 只允许 normal、permission_denied、critical_missing、
       metric_conflict 四类，与 09 文档的 AT-001 至 AT-004 一一对应；新增类型必须
       同步 runner 的执行条件，否则加载即报错，不会静默退化成「未知类型跳过」。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Final

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from ..core.errors import CEPErrorCode

__all__ = [
    "EVAL_API_VERSION",
    "EVAL_KIND",
    "CASE_TYPES",
    "CASE_STATUSES",
    "EXPECT_STATUSES",
    "SuiteMetadata",
    "EvalCase",
    "EvalSuite",
    "CaseResult",
    "EvalRun",
]

#: 评测集契约版本。
EVAL_API_VERSION: Final[str] = "cep/v3"

#: 资源类型，固定为 EvalSuite。
EVAL_KIND: Final[str] = "EvalSuite"

#: 用例类型词表。四类行为各自对应一条必须守住的基线。
CASE_TYPES: Final[tuple[str, ...]] = (
    "normal",
    "permission_denied",
    "critical_missing",
    "metric_conflict",
)

#: 单条用例的判定词表。
#:
#: passed 表示期望与实测一致；failed 表示两者不一致（契约与实现有偏差，必须暴露）；
#: error 表示该用例在当前实现下根本无法执行（例如场景不可构造），既不能算通过，
#: 也不该伪装成失败。
CASE_STATUSES: Final[tuple[str, ...]] = ("passed", "failed", "error")

#: 期望的组装结果词表。degraded 表示有来源被降级但未阻断。
EXPECT_STATUSES: Final[tuple[str, ...]] = ("success", "degraded", "blocked")


class SuiteMetadata(BaseModel):
    """评测集的元信息。

    属性:
        name: 评测集名，写入 EvalRun 的 suite_name，是账本里的检索键。
        owner: 归属方，用于变更追责；可省略，省略即无人认领。
        version: 评测集版本，写入 EvalRun 的 suite_version。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    name: str = Field(min_length=1, description="评测集名")
    owner: str | None = Field(default=None, description="归属方")
    version: str = Field(min_length=1, description="评测集版本")

    @field_validator("name", "version")
    @classmethod
    def _check_identifier(cls, value: str) -> str:
        """名字与版本必须非空且不含空白。

        带空白的名字无法用作账本检索键，且在两处配置之间比对时永远不相等，
        属于最难排查的一类静默失效。
        """

        if any(char.isspace() for char in value):
            raise ValueError(
                f"评测集 metadata 的该字段不允许包含空白字符，当前值：{value!r}。"
                "它同时是账本的检索键，带空白会让按名检索永远不命中"
            )
        return value


class EvalCase(BaseModel):
    """一条评测用例。

    字段刻意与 08 文档的评测口径保持一致：expect_profile 回答「这条用例要求走哪个
    场景」，expect_error 回答「是否必须被某个错误码拦下」，expect_status 回答
    「这次组装的最终结果」。三者一起才构成一条可判定的期望——只断言错误码会漏掉
    「错误码对了但场景走错」的情况，只断言状态则无法区分「权限拒绝」与「关键缺失」。

    属性:
        id: 用例标识，同一评测集内唯一（例如 AT-001）。
        type: 用例类型，取 CASE_TYPES 之一，决定执行条件如何构造。
        task: 任务原文，直接作为 ResolveRequest.task 送进流水线。
        expect_profile: 期望锁定的场景名。
        expect_error: 期望的错误码；None 表示期望不被拦下。
        expect_status: 期望的组装结果，取 EXPECT_STATUSES 之一。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    id: str = Field(min_length=1, description="用例标识，评测集内唯一")
    type: str = Field(min_length=1, description="用例类型，决定执行条件如何构造")
    task: str = Field(min_length=1, description="任务原文")
    expect_profile: str = Field(min_length=1, description="期望锁定的场景名")
    expect_error: str | None = Field(
        default=None,
        description="期望的错误码；None 表示期望不被拦下",
    )
    expect_status: str = Field(min_length=1, description="期望的组装结果")

    @field_validator("type")
    @classmethod
    def _check_type(cls, value: str) -> str:
        """用例类型必须落在封闭词表内。"""

        if value not in CASE_TYPES:
            raise ValueError(
                f"用例类型必须是 {'、'.join(CASE_TYPES)} 之一，当前值：{value}。"
                "类型决定执行条件怎么构造，未知类型无法映射到任何执行条件，"
                "静默跳过等于让评测集悄悄少测一条"
            )
        return value

    @field_validator("expect_error")
    @classmethod
    def _check_expect_error(cls, value: str | None) -> str | None:
        """期望错误码必须是已定义的 CEP 错误码。"""

        if value is None:
            return None
        try:
            CEPErrorCode(value)
        except ValueError as exc:
            raise ValueError(
                f"expect_error 必须是 CEP 统一错误码之一，当前值：{value}。"
                "错误码拼错会让这条用例永远失败，而真实原因只是配置笔误"
            ) from exc
        return value

    @field_validator("expect_status")
    @classmethod
    def _check_expect_status(cls, value: str) -> str:
        """期望结果必须落在固定词表内。"""

        if value not in EXPECT_STATUSES:
            raise ValueError(
                f"expect_status 必须是 {'、'.join(EXPECT_STATUSES)} 之一，"
                f"当前值：{value}。词表固定才能按结果聚合统计"
            )
        return value


class EvalSuite(BaseModel):
    """一份基线评测集。

    属性:
        apiVersion: 契约版本，必须是 cep/v3。
        kind: 资源类型，必须是 EvalSuite。
        metadata: 评测集元信息。
        cases: 用例列表，至少一条，标识不得重复。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    apiVersion: str = Field(min_length=1, description="契约版本")
    kind: str = Field(min_length=1, description="资源类型")
    metadata: SuiteMetadata = Field(description="评测集元信息")
    cases: list[EvalCase] = Field(min_length=1, description="用例列表")

    @model_validator(mode="after")
    def _check_suite(self) -> EvalSuite:
        """校验契约版本、资源类型与用例标识唯一性。"""

        if self.apiVersion != EVAL_API_VERSION:
            raise ValueError(
                f"评测集的 apiVersion 必须是 {EVAL_API_VERSION}，"
                f"当前值：{self.apiVersion}。契约版本不一致时字段语义可能已经变化"
            )
        if self.kind != EVAL_KIND:
            raise ValueError(
                f"评测集的 kind 必须是 {EVAL_KIND}，当前值：{self.kind}。"
                "kind 用于把评测集与 Spec、规则等其他配置资产区分开"
            )

        seen: set[str] = set()
        duplicates: list[str] = []
        for case in self.cases:
            if case.id in seen:
                duplicates.append(case.id)
            seen.add(case.id)
        if duplicates:
            raise ValueError(
                f"用例标识重复：{'、'.join(sorted(duplicates))}。"
                "标识是结果与账本的关联键，重复会让两条用例的结论互相覆盖"
            )
        return self


class CaseResult(BaseModel):
    """一条用例的判定结果。

    属性:
        case_id: 用例标识，与 EvalCase.id 对应。
        status: 判定结果，取 CASE_STATUSES 之一。
        expected: 期望摘要，至少包含 type、profile、error、status 四项。
        actual: 实测摘要，至少包含 status 与 error 两项；未执行的用例另带原因。
        detail: 中文说明。通过时写「期望与实测一致」，未通过时写清差异。
        latency_ms: 本条用例的实测耗时，毫秒；未执行时为 0。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    case_id: str = Field(min_length=1, description="用例标识")
    status: str = Field(min_length=1, description="判定结果")
    expected: dict[str, Any] = Field(
        default_factory=dict,
        description="期望摘要",
    )
    actual: dict[str, Any] = Field(
        default_factory=dict,
        description="实测摘要",
    )
    detail: str = Field(default="", description="中文说明")
    latency_ms: float = Field(default=0, ge=0, description="实测耗时，毫秒")

    @field_validator("status")
    @classmethod
    def _check_status(cls, value: str) -> str:
        """判定结果必须落在固定词表内。"""

        if value not in CASE_STATUSES:
            raise ValueError(
                f"判定结果必须是 {'、'.join(CASE_STATUSES)} 之一，当前值：{value}。"
                "三种取值语义不同，混用会让门禁统计失真"
            )
        return value


class EvalRun(BaseModel):
    """一次评测运行的完整结果，也是评测账本里的一行。

    计数与门禁不是自由字段：装载时会用 results 逐条复核 total、passed、failed、
    errors，并强制 gate_passed 等于「failed 与 errors 均为零」。这样即使调用方
    手工拼一个 EvalRun，也无法让一份含失败或错误的运行看起来通过了门禁。

    属性:
        run_id: 本次运行标识，同时是账本文件名。
        suite_name: 评测集名。
        suite_version: 评测集版本。
        started_at: 开始时刻。
        finished_at: 结束时刻。
        total: 用例总数。
        passed: 通过条数。
        failed: 失败条数（期望与实测不一致）。
        errors: 错误条数（无法执行或执行异常）。
        results: 逐条判定结果。
        gate_passed: 门禁结论，failed 与 errors 均为零时为 True。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    run_id: str = Field(min_length=1, description="本次运行标识")
    suite_name: str = Field(min_length=1, description="评测集名")
    suite_version: str = Field(min_length=1, description="评测集版本")
    started_at: datetime = Field(description="开始时刻")
    finished_at: datetime = Field(description="结束时刻")
    total: int = Field(ge=0, description="用例总数")
    passed: int = Field(ge=0, description="通过条数")
    failed: int = Field(ge=0, description="失败条数")
    errors: int = Field(ge=0, description="错误条数")
    results: list[CaseResult] = Field(default_factory=list, description="逐条判定结果")
    gate_passed: bool = Field(description="门禁结论")

    @model_validator(mode="after")
    def _check_accounting(self) -> EvalRun:
        """复核计数、时间顺序与门禁结论是否自洽。"""

        if self.finished_at < self.started_at:
            raise ValueError(
                "finished_at 不能早于 started_at："
                "时间顺序颠倒的运行记录无法用于耗时统计与账本排序"
            )

        if self.total != len(self.results):
            raise ValueError(
                f"total（{self.total}）必须等于 results 的条数（{len(self.results)}）。"
                "汇总与明细不一致时，报告与账本会对同一次评测给出两种结论"
            )

        counted = {"passed": 0, "failed": 0, "errors": 0}
        status_to_field = {"passed": "passed", "failed": "failed", "error": "errors"}
        for result in self.results:
            counted[status_to_field[result.status]] += 1
        for field_name, label in (
            ("passed", "通过"),
            ("failed", "失败"),
            ("errors", "错误"),
        ):
            declared = getattr(self, field_name)
            actual = counted[field_name]
            if declared != actual:
                raise ValueError(
                    f"{field_name}（{declared}）与逐条结果统计的{label}条数"
                    f"（{actual}）不一致。汇总必须由明细推导，"
                    "否则一次评测会出现两套数字"
                )

        expected_gate = self.failed == 0 and self.errors == 0
        if self.gate_passed != expected_gate:
            raise ValueError(
                f"gate_passed（{self.gate_passed}）与失败与错误计数不符："
                f"failed={self.failed}、errors={self.errors}。"
                "门禁只认「零失败且零错误」，任何手工放宽都会让评测失去回归保护作用"
            )
        return self
