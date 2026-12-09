"""本体平台 Provider：返回业务实体与语义关系。

本体平台回答「虎门转运中心属于哪个区域、承接哪条干线」这类语义问题，
是时效分析里「任务实体到知识域」映射的权威来源。与指标平台同属 critical：
两者任一缺失，分析都会在实体对不上、口径说不清的情况下继续给出结论。

为什么按 domain 而非实体名筛选：
    阶段 4 下发给 Agent 的工具约束是 domain（如 logistics/sc），对应
    「这次任务落在哪个知识域」。实体名由 Agent 在调用时自行给出，Provider
    只负责「在这个域内有哪些实体可用」。按实体名精确匹配会把 Agent 的
    模糊表述直接变成空结果，而按域过滤至多多返回几条同域实体，不损失正确性。

为什么 domain 用「包含」而不是「前缀」匹配：
    来源 URI 形如 onto://logistics/sc/transfer-nodes@v1.9#humen，域段落在
    协议与资源段之间。按包含匹配对 URI 结构变化（新增子路径、加查询段）更稳，
    同时避免把 onto://other/logistics/sc 这类「域段出现在异位」的 URI 误判。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any, Final

from ..core.types import Criticality, EvidenceAuthority
from .base import FixtureProvider
from .errors import ProviderError
from .models import Fragment, ProviderRequest

__all__ = ["OntologyProvider"]

#: 条目允许出现的字段名。entity 是身份字段；version 允许省略（本体版本由
#: 访问端点决定，夹具不臆造），声明了就原样带到 Fragment 上。
_ONTOLOGY_ENTRY_FIELDS: Final[frozenset[str]] = frozenset(
    {
        "entity",
        "content",
        "source_uri",
        "version",
        "sensitivity",
        "content_ref",
        "taint",
    }
)


class OntologyProvider(FixtureProvider):
    """本体平台 Provider（provider_id 为 ontology）。

    属性:
        provider_id: 固定为 ontology，与 config/providers 下的注册文件一致。
        required_scope: 业务语义读取能力域 scope。
        criticality: 固定 critical，关键实体关系缺失时限制结论或阻断。
        evidence_authority: 固定 authoritative，业务语义以此为准。
        identity_field: entity，仅用于装载期必填校验与报错定位。
        entry_fields: 条目允许字段，见模块常量。
    """

    provider_id = "ontology"
    required_scope = "ontology:read:logistics"
    criticality = Criticality.CRITICAL
    evidence_authority = EvidenceAuthority.AUTHORITATIVE
    identity_field = "entity"
    entry_fields = _ONTOLOGY_ENTRY_FIELDS

    def _build_fragment(self, entry: Mapping[str, Any]) -> Fragment:
        """把本体夹具条目映射成 Fragment。

        条目未声明 version 时保持 None：夹具的职责是如实转述来源元数据，
        编造一个看起来合理的版本号会让 Manifest 出现无法回指的引用。
        """

        return self._make_fragment(
            entry,
            version=self._optional_text(entry, "version"),
        )

    def _select_entries(
        self,
        request: ProviderRequest,
        entries: Sequence[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """按知识域筛选实体条目；未传 domain 时返回全部。

        未传 domain 返回全部是刻意的：盘点与调试场景需要看到域内全量实体，
        而生产取数必然由 Bundle 的 tools[].constraints 带上 domain。
        若这里对「未传」也报错，调试时只能靠伪造一个约束才能看到数据。
        """

        domain = self._constraint_text(request, "domain")
        if domain is None:
            return list(entries)

        needle = domain.strip("/").lower()
        if not needle:
            raise ProviderError(
                self.provider_id,
                f"约束 domain 去掉分隔符后为空：{domain!r}。"
                "空域段会匹配到全部实体，等于静默取消域过滤",
            )

        return [
            entry
            for entry in entries
            if needle in self._require_text(entry, "source_uri").lower()
        ]
