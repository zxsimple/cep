"""指标平台 Provider：按指标名与口径版本返回权威指标定义。

本Provider 是「转运时效为什么下降」这类分析的口径锚点。它返回的不是指标数值，
而是「该指标当前生效的口径定义」——包含统计口径、统计粒度、版本号与生效窗口。
数值由 Agent 主模型在阶段 7 按需另行取数，口径必须由这里统一，否则同一份
分析里会同时出现 v2.2 与 v2.3 两种定义，结论无法对账。

为什么关键度固定为 critical：
    指标口径是关键事实。口径缺失或冲突时，分析必须 Fail Closed，而不是退回
    「按经验估算」——那样算出来的结论没有任何来源可以追溯。

为什么权威性为 authoritative：
    与 config/providers/metric-platform.yaml 声明的 authority 一致。权威定义
    不得被检索片段或历史记忆覆盖，这是 V3.2 3.4 节原则 2 的落地方式。

筛选规则（对应任务书 B5）：
    1. constraints 里的 measure 按指标名精确匹配；
    2. constraints 里的 definition_version 按版本号精确匹配；
    3. 两者都不传时返回全部条目，便于调试与盘点；
    4. 传了 on_date 时再按生效窗口过滤（两端均含，未声明的一端视为无界）。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any, Final

from ..core.types import Criticality, EvidenceAuthority
from .base import FixtureProvider
from .models import Fragment, ProviderRequest

__all__ = ["MetricProvider"]

#: 条目允许出现的字段名。measure 是身份字段，version 与有效期是口径元数据。
_METRIC_ENTRY_FIELDS: Final[frozenset[str]] = frozenset(
    {
        "measure",
        "version",
        "valid_from",
        "valid_to",
        "content",
        "source_uri",
        "sensitivity",
        "content_ref",
        "taint",
    }
)


class MetricProvider(FixtureProvider):
    """指标平台 Provider（provider_id 为 metric_platform）。

    属性:
        provider_id: 固定为 metric_platform，与 config/providers 下的注册文件一致。
        required_scope: 指标读取能力域 scope，由阶段 2 的平台级鉴权授予。
        criticality: 固定 critical，指标口径缺失即 Fail Closed。
        evidence_authority: 固定 authoritative，权威定义优先于检索片段。
        identity_field: measure，仅用于装载期必填校验与报错定位。
        entry_fields: 条目允许字段，见模块常量。
    """

    provider_id = "metric_platform"
    required_scope = "metric:read:sc"
    criticality = Criticality.CRITICAL
    evidence_authority = EvidenceAuthority.AUTHORITATIVE
    identity_field = "measure"
    entry_fields = _METRIC_ENTRY_FIELDS

    def _build_fragment(self, entry: Mapping[str, Any]) -> Fragment:
        """把指标夹具条目映射成 Fragment。

        版本取条目的 version 而不是 request 里的 definition_version：request
        只是筛选条件，条目自身声明的版本才是这条证据的真实来源。若反过来用
        请求参数填版本，一条 v2.2 的定义会被标成 v2.3，来源追溯直接失真。
        """

        return self._make_fragment(
            entry,
            version=self._require_text(entry, "version"),
            valid_from=self._coerce_date(entry, "valid_from"),
            valid_to=self._coerce_date(entry, "valid_to"),
        )

    def _select_entries(
        self,
        request: ProviderRequest,
        entries: Sequence[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """按指标名、口径版本与生效窗口筛选条目。

        三条条件按「由粗到细」的顺序判断：先按指标名收敛到同一指标的几个版本，
        再按版本号收敛到唯一一条，最后按生效窗口判断该版本当天是否生效。
        顺序不能颠倒——先按日期过滤会把「当天没有生效版本」与「指标名写错」
        混成同一种空结果，排查方向完全不同。
        """

        measure = self._constraint_text(request, "measure")
        definition_version = self._constraint_text(request, "definition_version")

        selected: list[dict[str, Any]] = []
        for entry in entries:
            if measure is not None and str(entry.get("measure", "")).strip() != measure:
                continue

            if definition_version is not None:
                entry_version = str(entry.get("version", "")).strip()
                if entry_version != definition_version:
                    continue

            if not self._within_window(
                valid_from=self._coerce_date(entry, "valid_from"),
                valid_to=self._coerce_date(entry, "valid_to"),
                on_date=request.on_date,
            ):
                continue

            selected.append(entry)

        return selected
