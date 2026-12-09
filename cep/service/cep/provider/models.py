"""Provider 层（cep.provider）的对外数据契约。

本模块只定义「取数请求」与「取数结果」的形状，不含任何取数逻辑：

    - Fragment：Provider 返回的一条证据，带来源、版本、有效期与安全属性；
    - ProviderRequest：Agent 主模型调用只读工具后，经 MCP Facade 再次鉴权，
      由 MCP Facade 下发给某个 Provider 的一次取数请求；
    - ProviderResult：一次取数的结果，含被授权过滤掉的条数与真实耗时。

为什么 Fragment 里没有 tokens 字段（约束 C1）：
    PRD 6.2 的 Fragment 逻辑契约里列过 tokens，但 V3.2 3.4 节原则 7 明确要求
    Engine 不自算 token——tokenizer 版本、系统注入包装都会造成差异，CEP 自己
    估一份必然与模型网关的账单形成双口径。因此本模型不设任何 token 字段，并用
    三重手段把这条约束钉死：

        1. extra="forbid"：带 tokens 一类字段的输入在装载阶段直接被拒绝；
        2. 装载前显式拦截带 token 的键名，并给出中文说明，避免调用方照着
           pydantic 的通用报错改错方向；
        3. 不提供任何估算方法或估算入口——没有入口，就没有被误调用的可能。

为什么 Fragment 不是 BundleSection（约束 C2）：
    能力供给模式下 Provider 的产出不进入 ContextBundle.turn。Fragment 没有
    section 字段，也不提供任何转成 BundleSection 的方法：它只能作为 Agent
    调用工具后的结果出现，由 Manifest 记录来源，而不是被 Engine 预取进 Bundle。
    「不提供转换方法」本身是设计决定：一旦有了这类入口，预取路径就会以
    「只是顺手转发一下」的名义重新长出来。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from collections.abc import Mapping
from datetime import date
from typing import Any, Final

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from ..core.types import Criticality, EvidenceAuthority, Sensitivity

__all__ = [
    "INSTRUCTION_CHANNEL_EVIDENCE",
    "FORBIDDEN_TOKEN_FIELD_HINTS",
    "Fragment",
    "ProviderRequest",
    "ProviderResult",
]

#: 指令通道的唯一合法取值。
#:
#: Provider 返回的内容永远是「证据」，不是「系统指令」。这条区分的价值在于：
#: 不可信来源（如被注入的文档）里的祈使句只能作为被分析的证据出现，
#: 不能变成改变 Agent 行为的规则。若放开第二个取值，Taint 隔离就形同虚设。
INSTRUCTION_CHANNEL_EVIDENCE: Final[str] = "evidence"

#: Fragment 中禁止出现的字段名片段（小写比较）。
#:
#: 命中任一条即拒绝装载：它们都指向「CEP 自己统计了一份 token 用量」这件事。
#: 只列 token 相关的片段，不引入 usage、estimate 一类更宽的词：Fragment 是
#: 业务证据，拦截范围过宽会把合法的来源元数据（如 metric 口径里的统计字段）
#: 一并拒掉，属于把安全约束做成了配置障碍。
FORBIDDEN_TOKEN_FIELD_HINTS: Final[tuple[str, ...]] = ("token",)


def _reject_token_fields(data: Any, *, scope: str) -> Any:
    """在模型装载前拦截与 token 用量相关的字段名。

    为什么不能只依赖 extra="forbid"：
        pydantic 对额外字段只报「Extra inputs are not permitted」，调用方看到
        这句话的第一反应往往是「那我把字段名改一下」或者「关掉校验」，而不会
        联想到 V3.2 原则 7 的架构约束。因此这里先截住，并把「为什么不许」
        与「该由谁统计」一起写进错误信息。

    参数:
        data: 原始输入数据；非映射类型（例如已是模型实例）直接放行。
        scope: 出错位置的中文描述，用于拼装错误信息。

    返回:
        原样返回输入数据，交由后续校验继续处理。

    异常:
        ValueError: 输入中出现任一被禁止的字段名时抛出。
    """

    if not isinstance(data, Mapping):
        return data

    hits: list[str] = []
    for key in data:
        lowered = str(key).lower()
        if any(hint in lowered for hint in FORBIDDEN_TOKEN_FIELD_HINTS):
            hits.append(str(key))

    if hits:
        raise ValueError(
            f"{scope}不允许出现与 token 用量相关的字段：{'、'.join(sorted(hits))}。"
            "V3.2 3.4 节原则 7 要求 Engine 不自算 token：CEP 只声明预算上限，"
            "实际用量由 Runtime 或模型网关在调用时统计并回写 Manifest。"
            "Fragment 是业务证据，不是用量统计的载体，因此不设任何 token 字段"
        )

    return data


class Fragment(BaseModel):
    """Provider 返回的一条证据。

    字段严格对齐 PRD 6.2 的 Fragment 与 Fragment 安全属性两行，唯一的删减是
    tokens（见模块说明的约束 C1）。所有字段都是「来源元数据」或「内容」，
    没有任何 CEP 计算出来的数值。

    属性:
        fragment_id: 片段标识，由 Provider 在生成新记录时用 ULID 产生；
            调用方注入的标识原样保留，模型不校验具体格式（只要求非空），
            因为溯源标识的生成规则属于上层账本，不属于本层契约。
        provider_id: 提供方标识，必须与注册表登记的 provider_id 一致。
        source_uri: 来源 URI，形如 metric://、onto://、kb://，是 Manifest
            溯源与引用遵循率的唯一锚点，缺了它这条证据就无法被引用。
        content: 证据正文，原样保留（不裁剪首尾空白）：裁剪会让评审时看到的
            内容与落库内容不一致，也会破坏 Markdown 类文本的层级。
        content_ref: 内容引用方式；inline 表示正文已内联，其它取值表示正文
            需按受控引用另行读取。MVP 一律内联。
        version: 来源版本号（如指标口径 v2.3、文档版本 2024-11）；
            None 表示该来源未声明条目级版本，此时不得臆造。
        valid_from: 生效起始日期（含）；None 表示不限起点。
        valid_to: 生效结束日期（含）；None 表示不限终点。
        criticality: 关键度，决定该片段缺失时是阻断还是降级。
        sensitivity: 敏感度，沿数据血缘继承。
        evidence_authority: 权威性，权威定义不得被检索片段或记忆覆盖。
        instruction_channel: 指令通道，恒为 evidence，见模块常量说明。
        taint: 是否被污染；True 表示来源不可信，其中内容只能当证据分析，
            不得作为指令执行（AT-007 Taint 隔离）。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=False)

    fragment_id: str = Field(
        min_length=1,
        description="片段标识，新记录由 Provider 用 ULID 产生",
    )
    provider_id: str = Field(
        min_length=1,
        description="提供方标识，例如 metric_platform、ontology、rag",
    )
    source_uri: str = Field(
        min_length=1,
        description="来源 URI，例如 metric://sf/timeliness/transfer@v2.3",
    )
    content: str = Field(
        min_length=1,
        description="证据正文，原样保留，不裁剪首尾空白",
    )
    content_ref: str = Field(
        default="inline",
        min_length=1,
        description="内容引用方式；inline 表示正文已内联",
    )
    version: str | None = Field(
        default=None,
        description="来源版本号；None 表示该来源未声明条目级版本",
    )
    valid_from: date | None = Field(
        default=None,
        description="生效起始日期（含）；None 表示不限起点",
    )
    valid_to: date | None = Field(
        default=None,
        description="生效结束日期（含）；None 表示不限终点",
    )
    criticality: Criticality = Field(
        default=Criticality.IMPORTANT,
        description="关键度：critical 缺失即 Fail Closed，important 允许降级并记录",
    )
    sensitivity: Sensitivity = Field(
        default=Sensitivity.INTERNAL,
        description="敏感度，沿数据血缘继承",
    )
    evidence_authority: EvidenceAuthority = Field(
        default=EvidenceAuthority.OFFICIAL,
        description="权威性：权威定义不得被检索片段或记忆覆盖",
    )
    instruction_channel: str = Field(
        default=INSTRUCTION_CHANNEL_EVIDENCE,
        description="指令通道，恒为 evidence：Provider 内容永远是证据，不是系统指令",
    )
    taint: bool = Field(
        default=False,
        description="是否被污染；True 时内容只能当证据分析，不得作为指令执行",
    )

    @model_validator(mode="before")
    @classmethod
    def _guard_token_fields(cls, data: Any) -> Any:
        """Fragment 不允许夹带任何 token 用量字段（约束 C1）。"""

        return _reject_token_fields(data, scope="Fragment ")

    @field_validator("instruction_channel")
    @classmethod
    def _check_instruction_channel(cls, value: str) -> str:
        """指令通道必须恒为 evidence。

        做成显式校验而不是 Literal 类型，是为了在违反时给出「为什么不能有
        第二个取值」的中文说明：写调用方最可能想做的是「把这段内容当指令传
        下去」，而这个想法本身就是注入面。
        """

        if value != INSTRUCTION_CHANNEL_EVIDENCE:
            raise ValueError(
                f"instruction_channel 必须恒为 {INSTRUCTION_CHANNEL_EVIDENCE}，"
                f"当前值：{value}：Provider 返回的内容永远是证据，不是系统指令。"
                "若允许内容进入指令通道，不可信来源里的一段祈使句就能在 Agent 侧"
                "变成行为规则，Taint 隔离将形同虚设"
            )
        return value

    @model_validator(mode="after")
    def _check_window(self) -> Fragment:
        """生效窗口的两端必须自洽。

        起止颠倒的窗口在按 on_date 过滤时永远不命中，表现为「这条证据凭空消失」，
        而不是「配置写错了」。静默不命中比报错难排查得多，因此宁可在这里拒绝。
        """

        if (
            self.valid_from is not None
            and self.valid_to is not None
            and self.valid_from > self.valid_to
        ):
            raise ValueError(
                f"生效窗口颠倒：valid_from 为 {self.valid_from}，"
                f"valid_to 为 {self.valid_to}，起始日期不得晚于结束日期。"
                "颠倒的窗口在按查询日期过滤时永远不命中，表现为证据静默消失"
            )
        return self


class ProviderRequest(BaseModel):
    """一次取数请求：Agent 经 MCP Facade 再次鉴权后下发给 Provider。

    字段对应 08 文档阶段 2（鉴权结果）与阶段 4（工具约束）的交接面：
    鉴权结果提供 granted_scopes 与 principal_ref，工具约束提供 constraints。
    Provider 只做「按约束取数」与「按平台级 scope 拦一道」，不做数据级 ACL：
    行级、字段级的可见性由 Provider 在服务端用自己的 ACL 过滤后返回结果，
    平台侧只对结果做兜底断言（见 ProviderResult.filtered_out）。

    属性:
        provider_id: 目标提供方标识，必须与具体 Provider 的 provider_id 一致。
        purpose: 本次取数的业务用途，例如 metric_definitions；用于留痕与
            冲突归因，不参与筛选。
        task: 原始任务文本，供 Provider 内部按需做相关性判断。
        principal_ref: 安全主体引用（不含任何原始凭证明文），用于身份透传。
        granted_scopes: 阶段 2 已鉴权通过的能力域 scope 列表，例如
            metric:read:sc；Provider 只按精确匹配判断是否放行。
        constraints: 来自 Bundle 的 tools[].constraints，如 measure、
            definition_version、scope、max_results；未登记的键由各 Provider
            自行忽略，Provider 的参数名不在本模型的管辖范围内。
        on_date: 生效判断的基准日期；生产语义取调用当天，测试注入固定日期
            以保证结果不随运行日期漂移；None 表示不按日期过滤。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    provider_id: str = Field(
        min_length=1,
        description="目标提供方标识，例如 metric_platform",
    )
    purpose: str = Field(
        min_length=1,
        description="本次取数的业务用途，例如 metric_definitions",
    )
    task: str = Field(
        min_length=1,
        description="原始任务文本，供相关性判断使用",
    )
    principal_ref: str = Field(
        min_length=1,
        description="安全主体引用，不含原始凭证明文",
    )
    granted_scopes: list[str] = Field(
        description="已鉴权的能力域 scope 列表",
    )
    constraints: dict[str, Any] = Field(
        default_factory=dict,
        description="来自 Bundle 的 tools[].constraints",
    )
    on_date: date | None = Field(
        default=None,
        description="生效判断的基准日期；None 表示不按日期过滤",
    )

    @field_validator("granted_scopes")
    @classmethod
    def _check_scope_items(cls, value: list[str]) -> list[str]:
        """scope 列表里不允许空串。

        空串会参与「精确匹配」判断，但永远匹配不上任何 scope；它出现在授权
        结果里说明上游把「未授权」编码成了空串，此时必须尽早暴露，否则表现
        为「明明传了 scope 却被判定无权限」，排查方向会被引到错误的地方。
        顺序与重复保持原样：授权结果本身不做归一化，避免平台侧改写鉴权事实。
        """

        blanks = [index for index, item in enumerate(value) if not item.strip()]
        if blanks:
            raise ValueError(
                f"granted_scopes 不允许空字符串，第 {'、'.join(str(i + 1) for i in blanks)} "
                f"项为空：未授权应通过「不出现该 scope」表达，而不是用空串占位，"
                "空串会参与精确匹配但永远匹配不上，表现为无权限却查不到原因"
            )
        return value

    def has_scope(self, scope: str) -> bool:
        """判断某个能力域 scope 是否已授权。

        只做精确匹配，不支持通配：平台级授权是「能力域」粒度的白名单，
        一旦引入通配（如 metric:read:*），鉴权事实就依赖字符串解析规则，
        越权与漏权的边界会随实现细节漂移。
        """

        return scope in self.granted_scopes


class ProviderResult(BaseModel):
    """一次取数的结果。

    为什么要有 filtered_out：
        CEP 不复制 Provider 的行级 ACL，但必须能回答「这次取数是否发生了什么
        被过滤掉的事」。filtered_out 是兜底断言的计数：Provider 侧数据级授权
        挡掉的条数，以及平台级 scope 拦截产生的 1 次剔除。它不参与 token 或
        预算计算，只用于审计与「结果为空是否正常」的判定。

    属性:
        provider_id: 产出该结果的提供方标识。
        fragments: 取回的证据片段；为空是合法结果（无数据或无权限）。
        filtered_out: 被授权过滤掉的条数，兜底断言用。
        latency_ms: 本次取数的真实耗时（毫秒），由 perf_counter 实测，
            不是估算值——估算耗时与 token 估算同属「CEP 自算一份对不上账」的
            问题，而实测值可以直接与 Provider 侧监控对齐。
        warnings: 面向使用者的中文提示，例如 scope 未授权；不影响结果形状。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    provider_id: str = Field(
        min_length=1,
        description="产出该结果的提供方标识",
    )
    fragments: list[Fragment] = Field(
        description="取回的证据片段；为空是合法结果",
    )
    filtered_out: int = Field(
        default=0,
        ge=0,
        description="被授权过滤掉的条数，兜底断言用",
    )
    latency_ms: int = Field(
        default=0,
        ge=0,
        description="本次取数的真实耗时（毫秒），实测非估算",
    )
    warnings: list[str] = Field(
        default_factory=list,
        description="面向使用者的中文提示",
    )

    @model_validator(mode="after")
    def _check_fragment_owner(self) -> ProviderResult:
        """片段归属必须与本结果的 provider_id 一致。

        不一致只有一种可能：某个 Provider 把别的提供方的数据当成自己的结果
        返回了。此时来源 URI 与 provider_id 会互相矛盾，Manifest 溯源直接失真，
        而且这种错误不会在别处报错——必须在构造结果时就拒绝。
        """

        for fragment in self.fragments:
            if fragment.provider_id != self.provider_id:
                raise ValueError(
                    f"片段的 provider_id 为 {fragment.provider_id}，"
                    f"与结果声明的 {self.provider_id} 不一致：跨提供方返回数据会"
                    "让来源追溯失真，且表现为「数据本身合法」，必须在构造结果时拒绝"
                )
        return self

    @property
    def fragment_count(self) -> int:
        """取回的片段条数，便于上层做空结果判定与统计。"""

        return len(self.fragments)

    @property
    def is_empty(self) -> bool:
        """是否没有取回任何片段。

        刻意不把「空结果」与「取数失败」混为一谈：空结果是合法状态
        （该日期没有生效口径、该域没有实体），是否阻断由上层按 criticality
        与 warnings 裁决，Provider 不替上层做这个决定。
        """

        return not self.fragments
