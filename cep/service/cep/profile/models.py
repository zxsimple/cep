"""Profile 产物的数据契约（cep.profile.models）。

背景（P1：把场景配置编译成 Profile 下发）：
    改造前运行时每一轮都要向 CEP 发 /v1/context/resolve，取数一律经
    /v1/tools/invoke 代理，运行时与平台强耦合。目标是把场景配置一次性编译成
    Profile 下发给运行时，由运行时自持执行：本地解析意图、本地渲染轮次段、
    按固化好的口径常量直接向 Provider 直连取数。

    Profile 因此不是「一份上下文包」，而是一份可缓存的场景执行说明。它的字段
    全部来自配置资产（Spec、工具目录、度量目录、提示词目录、意图规则），
    不包含任何本次任务的业务数据：业务数据仍然在阶段 7 由运行时按需取回。

三条硬约束在本模块的落点：
    1. 确定性：Profile 的字段顺序与取值只由配置决定，spec_hash 覆盖编译所用
       Spec 的规范化内容，不含编译时刻；compiled_at 不参与摘要计算，因此同一份
       配置编译两次得到的产物除 compiled_at 外逐字节一致（可用固定 compiled_at
       注入做快照比对）。
    2. 口径固化：tools[].constraints 必须已经写入场景级口径常量
       （measure、definition_version、valid_from），运行时不需要再回查场景。
       空的 constraints 等于没固化任何常量，本模块直接拒绝。
    3. Fail Closed 声明外显：fail_closed 明确写出「关键上下文缺失时阻断」与
       「口径冲突时的处置」，避免运行时各自实现一套默认值。

能力供给的形态（改造点）：
    Profile 下发的不是「一个可以代取数的 HTTP 端点」，而是「怎么接」。
    Provider 的真实供给方式是宿主原生能力——MCP server 的启动描述、Skill 的路径、
    CLI 命令，因此 tools[] 与 providers[] 都带 channel 与 channel_config，
    由运行时用宿主原生能力直接接入。channel_config 里的相对路径一律保持相对，
    只附一条 root_hint 说明相对哪个根解析：Profile 会被下发到别的机器，
    编译期把相对路径转成绝对路径，在运行时那边必然错。
    只能经 CEP 代理读取的 Provider（channel 为 http）才走
    POST /v1/providers/{id}/read，且它只是本地 fixtures 的调试通道，
    不是主链路，出处在 debug_fetch_endpoint。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

import re
from datetime import datetime
from typing import Any, Final

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

__all__ = [
    "PROFILE_SCHEMA_VERSION",
    "DEFAULT_PROFILE_TTL_SECONDS",
    "MAX_PROFILE_TTL_SECONDS",
    "MEASURE_CONSTRAINTS_KEY",
    "ON_MEASURE_CONFLICT_POLICIES",
    "ON_MEASURE_CONFLICT_FAIL_CLOSED",
    "ON_CRITICAL_MISSING_FAIL_CLOSED",
    "KNOWN_CHANNELS",
    "DEFAULT_CHANNEL",
    "CHANNEL_HTTP",
    "ROOT_HINT_KEY",
    "ROOT_HINT_CEP",
    "StableSection",
    "ProfileTool",
    "ProfileProvider",
    "ProfileBudget",
    "ProfileIntentRule",
    "ProfileTurnTemplate",
    "ProfileFailClosed",
    "Profile",
]

#: 当前 Profile 产物的 schema 版本。产物结构发生不兼容变更时必须提升该值，
#: 由运行时按版本号判断能否解析，而不是靠字段探测猜测。
PROFILE_SCHEMA_VERSION: Final[int] = 1

#: Profile 的缺省有效期（秒）。
#:
#: 300 秒的取值理由：配置变更后运行时最多缓存 5 分钟，与人工发布评审的节奏
#: 同一量级；更长的 TTL 会让「改了配置却没生效」变成一类需要反复排查的问题。
DEFAULT_PROFILE_TTL_SECONDS: Final[int] = 300

#: Profile 有效期的上限（秒）。
#:
#: 900 秒是硬上限而不是建议值：能力凭证与编译产物都必须能在一次值班周期内
#: 自然过期，超过这个量级的缓存会让撤权（例如某来源被收回 scope）延迟生效。
MAX_PROFILE_TTL_SECONDS: Final[int] = 900

#: 场景级口径在 tools[].constraints 里的固化键名。
#:
#: 用列表而不是单个对象：一个场景可以声明多条口径，扁平三键只能承载首条，
#: 完整清单必须另有一处可读的存放位置，否则多口径场景在产物里会静默丢口径。
MEASURE_CONSTRAINTS_KEY: Final[str] = "measures"

#: fail_closed.on_measure_conflict 的合法取值。
#:
#: fail_closed 表示口径无法确定性裁决（例如同一指标出现两个 active 版本）时
#: 阻断分析；record_and_continue 表示只留痕并继续。当前编译产物固定取前者：
#: 口径冲突时继续分析，结论会建立在两套互相矛盾的定义之上。
ON_MEASURE_CONFLICT_POLICIES: Final[frozenset[str]] = frozenset(
    {"fail_closed", "record_and_continue"}
)

#: 关键上下文缺失时的固定动作，与 Spec 的 policy.criticality_on_missing 同源。
ON_CRITICAL_MISSING_FAIL_CLOSED: Final[str] = "fail_closed"

#: 口径冲突时的固定处置：无法确定性裁决即阻断。
#:
#: 与 record_and_continue 的区别在于「谁承担错误口径的后果」：继续分析时由
#: 使用者承担（拿到两套矛盾定义却不知道），阻断时由配置维护人承担（改配置
#: 才能继续）。口径是审计与对账的锚点，因此取阻断。
ON_MEASURE_CONFLICT_FAIL_CLOSED: Final[str] = "fail_closed"

#: Spec 内容摘要的格式：sha256 加 64 位小写十六进制。
_SPEC_HASH_PATTERN: Final[re.Pattern[str]] = re.compile(r"^sha256:[0-9a-f]{64}$")

#: 接入通道的合法取值。
#:
#: mcp 表示宿主以 MCP server 方式接入（启动或连接描述随 channel_config 下发），
#: skill 表示以本地 Skill 路径接入，cli 表示以命令行工具接入，
#: http 表示只能经 CEP 代理读取（本地 fixtures 调试通道，不是主链路）。
#:
#: 取值集合与 provider.declaration 的 PROVIDER_CHANNELS 一致：两处必须同时改，
#: 否则会出现「配置层接受、产物层拒绝」的错配。这里刻意各自声明一份常量而不是
#: 互相导入——Profile 是独立下发的产物契约，不应为一个词表把配置层拉进依赖。
KNOWN_CHANNELS: Final[tuple[str, ...]] = ("mcp", "skill", "cli", "http")

#: 缺省接入通道。
#:
#: 取 mcp 与改造前的语义一致：改造前 ProfileTool 只有 kind，取值恒为 mcp。
#: 注意缺省值只作用于「调用方没写 channel」的情形，编译产物里编译器总是显式写，
#: 取不到 Provider 声明时会显式回落 http（见 compiler 的 _resolve_channel）。
DEFAULT_CHANNEL: Final[str] = "mcp"

#: 只能经 CEP 代理读取的通道名。
#:
#: 该通道就是需求里的「调试通道」：Provider 没有 MCP、Skill 或 CLI 接入方式时，
#: 运行时只能回落到 POST /v1/providers/{id}/read 由 CEP 代取数据。
CHANNEL_HTTP: Final[str] = "http"

#: channel_config 里说明「相对路径相对哪个根解析」的键名。
ROOT_HINT_KEY: Final[str] = "root_hint"

#: 相对路径的根提示取值：相对 CEP 仓库根目录。
#:
#: 编译期只声明根提示、不把相对路径改写成绝对路径，理由见 compiler 模块里
#: _with_root_hint 的注释：Profile 会被下发到别的机器，绝对路径在那边必然错。
ROOT_HINT_CEP: Final[str] = "cep"


class _ProfileSection(BaseModel):
    """Profile 内所有段落的公共基类：只禁止额外字段。

    刻意不打开 str_strip_whitespace：段落正文与提示词的首尾空白、换行是内容
    的一部分，裁剪会让运行时渲染出来的段边界与评审时看到的版本不一致。
    需要「不允许空串」的字段各自用 min_length 或校验器表达。
    """

    model_config = ConfigDict(extra="forbid")


def _validate_channel_value(value: str) -> str:
    """校验接入通道取值：必须在固定词表内，且不含空白。

    为什么必须白名单：通道决定运行时用哪种宿主原生能力接入 Provider，写错一个
    字母就意味着运行时接不上这个来源，而运行时的失败信息只会是「连不上」，
    不会告诉你「产物里这个词拼错了」。取值集合与 provider.declaration 的
    PROVIDER_CHANNELS 一致。

    刻意不做大小写归一：把 MCP 静默接受成 mcp 会让「产物里写着 MCP、别的组件按
    mcp 比较」这类不一致永远查不出来。

    参数:
        value: 待校验的通道取值。

    返回:
        原样返回的通道取值。

    异常:
        ValueError: 为空、包含空白或不在词表内。
    """

    if not value:
        raise ValueError(
            "channel 不能为空：它决定运行时用哪种宿主原生能力接入 Provider，"
            "留空时运行时会退回到只能经 CEP 代理取数"
        )
    if any(character.isspace() for character in value):
        raise ValueError(
            f"channel 不允许包含空白字符，当前值：{value!r}："
            "通道取值是运行时按字面比较的契约，带空白会导致比对永远不命中"
        )
    if value not in KNOWN_CHANNELS:
        allowed = "、".join(KNOWN_CHANNELS)
        raise ValueError(
            f"channel 只能是 {allowed} 之一，当前值：{value}："
            "通道说明 Agent 运行时用哪种宿主原生能力接入该 Provider"
            "（MCP server、本地 Skill、命令行工具，或只能经 CEP 代理取数的 http），"
            "非法取值会让运行时接不上这个 Provider"
        )
    return value


def _check_channel_config_present(model: Any) -> Any:
    """非 http 通道必须带接入参数，否则运行时接不上。

    为什么这条不变量必须条件化（只在显式声明 channel 时生效）：
        channel 缺省为 mcp、channel_config 缺省为空，这是向后兼容所必需的——
        改造前的构造代码与历史产物都不写这两个字段，两者都缺省时必须仍然可用；
        历史产物重新装载时 channel 不在 model_fields_set 里，同样必须放行。
        只有「调用方显式写了某条非 http 通道，却没给任何接入描述」才是真正的配置
        缺陷：宿主既没有启动描述、也没有 Skill 路径或 CLI 命令，产物看着完整，
        运行时却无从接入。

    http 通道例外：数据由 CEP 代取，本来就不需要接入参数。

    参数:
        model: 已构造完成的 ProfileTool 或 ProfileProvider。

    返回:
        原样返回的模型对象。

    异常:
        ValueError: 显式声明了非 http 通道，但接入参数为空。
    """

    if "channel" not in model.model_fields_set:
        return model
    if model.channel == CHANNEL_HTTP:
        return model
    if not model.channel_config:
        raise ValueError(
            f"channel 为 {model.channel} 时 channel_config 不能为空："
            "channel_config 是给 Agent 运行时接入用的描述（mcp 给 transport 与"
            "启动或连接参数、skill 给名称与路径、cli 给命令），"
            "只给通道不给描述时运行时知道该用哪种宿主能力却无从接入，"
            "产物看起来完整、实际接不上"
        )
    return model


class StableSection(_ProfileSection):
    """稳定段：长期不变的角色与硬约束正文。

    稳定段是模型中可复用前缀缓存的部分，因此它必须自含正文：运行时不能再回查
    提示词目录，否则每一轮都要多一次远程调用，编译下发就失去意义。

    属性:
        section: 段名，与 Spec 的 rendering.stable 声明一一对应。
        content: 段正文，原样取自提示词目录（含换行与缩进）。
        source: 可追溯出处，形如 prompt://cep/stable/段名；为空表示该段无固定出处。
    """

    section: str = Field(min_length=1, description="段名，与 Spec 的 rendering.stable 对应")
    content: str = Field(min_length=1, description="段正文，原样取自提示词目录")
    source: str | None = Field(
        default=None,
        description="可追溯出处，形如 prompt://cep/stable/段名；为空表示无固定出处",
    )


class ProfileTool(_ProfileSection):
    """下发给运行时的只读工具及其已固化的场景级约束。

    字段与 08 文档「Bundle 的 tools 段」保持一致，便于运行时把 Profile 的
    工具段直接当作本地工具清单使用，不需要再做一次字段翻译。

    属性:
        name: 工具名，即运行时看到的可调用名称。
        kind: 工具通道类型，当前固定为 mcp。
        channel: 该工具背后 Provider 的接入通道，取自 config/providers 的声明，
            取值形如 mcp、skill、cli、http；缺省 mcp 与改造前的产物等价。
        channel_config: 该通道的接入参数（MCP server 启动描述、Skill 路径或
            CLI 命令）。相对路径保持相对，并附带 root_hint 说明相对哪个根解析。
        description: 面向模型的中文说明，帮助判断该工具是否适用。
        constraints: 调用约束。基线来自工具目录，指标类工具再叠加场景级口径
            三键（measure、definition_version、valid_from）与完整口径清单。
            不允许为空：空的约束等于没固化任何场景级常量，取数会退回到
            「按任务文本猜口径」的老路。
        authz: 鉴权声明（scope 与 readonly），只读约束在此体现。
    """

    name: str = Field(min_length=1, description="工具名")
    kind: str = Field(default="mcp", description="工具通道类型，当前固定为 mcp")
    channel: str = Field(
        default=DEFAULT_CHANNEL,
        description="Provider 的接入通道：mcp、skill、cli 或 http，取自 Provider 声明",
    )
    channel_config: dict[str, Any] = Field(
        default_factory=dict,
        description="通道接入参数；相对路径保持相对并带 root_hint，由运行时自行解析",
    )
    description: str = Field(min_length=1, description="面向模型的中文说明")
    constraints: dict[str, Any] = Field(
        description="调用约束，已固化场景级口径常量，不允许为空",
    )
    authz: dict[str, Any] = Field(
        default_factory=dict,
        description="鉴权声明，含 scope 与 readonly 两项",
    )
    argument_defaults: dict[str, Any] = Field(
        default_factory=dict,
        description=(
            "场景级默认参数，运行时与本轮模型给出的参数合并（模型优先）。"
            "用于补齐「本场景恒定」或「必须由任务生成」的必填参数；"
            "字符串值里的 {task} 由运行时替换为本轮任务文本。"
        ),
    )

    @field_validator("constraints")
    @classmethod
    def _check_constraints_not_empty(cls, value: dict[str, Any]) -> dict[str, Any]:
        """工具约束必须非空。

        这是编译期的产物契约而不是普通字段校验：约束为空说明编译器没有把
        场景级口径固化进来，运行时拿到的工具清单无法锁定版本，取数会退回
        「按任务文本猜口径」，多轮对话的 follow-up 句子就会拿不到版本。
        """

        if not value:
            raise ValueError(
                "tools[].constraints 不能为空：Profile 的每个工具都必须固化场景级"
                "常量（至少包含 context.measures 声明的口径三键），"
                "空的约束等于没固化任何常量，取数会退回按任务文本猜口径，"
                "多轮对话里不含指标名的句子就会拿不到版本"
            )
        return value

    @field_validator("channel")
    @classmethod
    def _check_channel(cls, value: str) -> str:
        """接入通道取值必须落在词表内，规则见 _validate_channel_value。"""

        return _validate_channel_value(value)

    @model_validator(mode="after")
    def _check_channel_config(self) -> ProfileTool:
        """非 http 通道必须带接入参数，规则见 _check_channel_config_present。"""

        return _check_channel_config_present(self)


class ProfileProvider(_ProfileSection):
    """按 Provider 维度给出的接入视图。

    为什么 Profile 需要这一层：tools[] 是「按工具」的视图，一个工具背后可能是
    多个用途共用的 Provider；运行时若想直接按 Provider 接入（例如只需挂载一个
    MCP server，而不是逐个工具挂载），不必自己把「用途 → Provider」再推一遍。
    本视图与 tools[] 同源同一次编译产出，两者不可能不一致。

    属性:
        provider_id: 提供方标识，与 Spec 的 sources[].provider 一致。
        channel: 接入通道，取自 Provider 声明；缺省 mcp。
        channel_config: 通道接入参数；相对路径保持相对并带 root_hint。
        purposes: 本 Provider 在本场景承担的用途，按 Spec 声明顺序去重。
        authority: 权威性，取自 Provider 声明；未声明时为 None。
        acl_mode: 权限模式，取自 Provider 声明；未声明时为 None。
    """

    provider_id: str = Field(min_length=1, description="提供方标识，与 Spec 的 sources 一致")
    channel: str = Field(
        default=DEFAULT_CHANNEL,
        description="接入通道：mcp、skill、cli 或 http，取自 Provider 声明",
    )
    channel_config: dict[str, Any] = Field(
        default_factory=dict,
        description="通道接入参数；相对路径保持相对并带 root_hint，由运行时自行解析",
    )
    purposes: list[str] = Field(
        default_factory=list,
        description="本 Provider 在本场景承担的用途，按 Spec 声明顺序去重",
    )
    authority: str | None = Field(
        default=None,
        description="权威性，取自 Provider 声明；未声明时为 None",
    )
    acl_mode: str | None = Field(
        default=None,
        description="权限模式，取自 Provider 声明；未声明时为 None",
    )

    @field_validator("channel")
    @classmethod
    def _check_channel(cls, value: str) -> str:
        """接入通道取值必须落在词表内，规则见 _validate_channel_value。"""

        return _validate_channel_value(value)

    @model_validator(mode="after")
    def _check_channel_config(self) -> ProfileProvider:
        """非 http 通道必须带接入参数，规则见 _check_channel_config_present。"""

        return _check_channel_config_present(self)

    @field_validator("purposes")
    @classmethod
    def _check_purposes_not_blank(cls, value: list[str]) -> list[str]:
        """用途清单里不允许出现空串。

        空用途既不会命中任何工具，也不会报错，表现为「Provider 在产物里但没有
        任何能力可接」，属于最难排查的静默失效。
        """

        blanks = [index for index, item in enumerate(value) if not item.strip()]
        if blanks:
            raise ValueError(
                "providers[].purposes 不允许包含空字符串，第 "
                f"{'、'.join(str(index + 1) for index in blanks)} 项为空："
                "空用途不会命中任何工具，表现为 Provider 在产物里却没有任何能力可接"
            )
        return value


class ProfileBudget(_ProfileSection):
    """Token 预算：输入总量、输出预留与降级顺序。

    与 Spec 的 budget 同构，运行时据此裁剪上下文。CEP 仍然不自算 token
    （V3.2 原则 7），这里只声明上限。

    属性:
        max_input: 上下文输入预算总量（token），必须大于 output_reserve。
        output_reserve: 为模型输出预留的额度（token），不占用输入预算。
        degrade_order: 超预算时的降级顺序，关键事实不进入该序列。
    """

    max_input: int = Field(gt=0, description="上下文输入预算总量（token）")
    output_reserve: int = Field(ge=0, description="为模型输出预留的额度（token）")
    degrade_order: list[str] = Field(
        default_factory=list,
        description="超预算时的降级顺序，关键事实不进入该序列",
    )

    @model_validator(mode="after")
    def _check_budget_relation(self) -> ProfileBudget:
        """max_input 必须大于 output_reserve，与 Spec 的 V2 规则一致。"""

        if self.max_input <= self.output_reserve:
            raise ValueError(
                f"budget.max_input（{self.max_input}）必须大于 budget.output_reserve"
                f"（{self.output_reserve}）：输出预留不占用输入预算，"
                "两者重叠时上下文将没有可用空间"
            )
        return self


class ProfileIntentRule(_ProfileSection):
    """一条供运行时本地解析意图的规则。

    运行时自持执行之后，场景判定不再由 CEP 完成：Profile 把自己场景对应的
    规则一起下发，运行时对任务文本做确定性子串匹配即可判断「这条任务是否属于
    本场景」，不需要任何远程调用。

    属性:
        rule_id: 规则标识，由规则内容摘要派生，与文件书写顺序无关；
            同一份规则集在任何机器上都得到同一个标识，便于留痕与去重。
        keywords: 关键词列表，对任务文本做子串命中。
        entities: 实体列表，用于二次确认区域与节点范围。
        score: 命中全部模式时的得分上界（0 到 1），供运行时按同一口径排序。
        profile: 目标场景名，与 Profile 的 profile_name 一致。
    """

    rule_id: str = Field(min_length=1, description="规则标识，由规则内容摘要派生")
    keywords: list[str] = Field(
        default_factory=list,
        description="关键词列表，对任务文本做子串命中",
    )
    entities: list[str] = Field(
        default_factory=list,
        description="实体列表，对任务文本做子串命中",
    )
    score: float = Field(
        ge=0.0,
        le=1.0,
        description="命中全部模式时的得分上界，取值 0 到 1",
    )
    profile: str = Field(min_length=1, description="目标场景名，与本 Profile 一致")

    @model_validator(mode="after")
    def _check_patterns_present(self) -> ProfileIntentRule:
        """关键词与实体不能同时为空。

        两者都为空的规则永远不会命中，却会出现在下发的规则清单里，让运行时
        以为「本场景有规则可依」，实际只能靠显式场景提示。
        """

        if not self.keywords and not self.entities:
            raise ValueError(
                f"意图规则 {self.rule_id} 的 keywords 与 entities 不能同时为空："
                "没有任何模式的规则永远不命中，却会让运行时误以为本场景有规则可用"
            )
        return self

    @field_validator("keywords", "entities")
    @classmethod
    def _check_patterns_not_blank(cls, value: list[str]) -> list[str]:
        """模式列表里不允许出现空串。

        空串是任意文本的子串，会让该规则对所有任务无条件命中，等于绕过场景判定。
        """

        blanks = [index for index, item in enumerate(value) if not item.strip()]
        if blanks:
            raise ValueError(
                "keywords 与 entities 不允许包含空字符串，第 "
                f"{'、'.join(str(index + 1) for index in blanks)} 项为空："
                "空模式是任意文本的子串，会让该规则无条件命中"
            )
        return value


class ProfileTurnTemplate(_ProfileSection):
    """轮次段模板：运行时本地渲染每一轮任务上下文用的骨架。

    轮次段只允许 task_context 一个段名（Spec 的 V4 白名单），业务知识一律
    走工具按需取回。这里下发的是「怎么描述这一轮任务」的固定措辞，
    运行时把本轮的 task 填进去即可，不需要再向 CEP 请求。

    属性:
        section: 段名，固定为 task_context。
        content: 段正文模板，原样取自提示词目录。
    """

    section: str = Field(min_length=1, description="段名，固定为 task_context")
    content: str = Field(min_length=1, description="段正文模板，原样取自提示词目录")


class ProfileFailClosed(_ProfileSection):
    """Fail Closed 声明：关键事实缺失与口径冲突时的固定动作。

    这两个动作必须由 Profile 显式声明，而不是留给运行时取默认值：默认值一旦
    漂移，同一份配置在不同运行时上的阻断行为就会不一致，事后无法解释
    「为什么这次没有产出」。

    属性:
        on_critical_missing: 关键上下文缺失时是否阻断，恒为 true（取值为
            fail_closed 时为真）。写成显式布尔位是为了让运行时不必解析字符串。
        on_measure_conflict: 口径冲突时的处置，取 fail_closed 或
            record_and_continue；当前编译产物固定为 fail_closed。
    """

    on_critical_missing: bool = Field(
        description="关键上下文缺失时是否阻断分析；true 表示必须 Fail Closed",
    )
    on_measure_conflict: str = Field(
        description="口径冲突时的处置：fail_closed 或 record_and_continue",
    )

    @field_validator("on_measure_conflict")
    @classmethod
    def _check_on_measure_conflict(cls, value: str) -> str:
        """口径冲突处置必须是固定词表内的取值。"""

        if value not in ON_MEASURE_CONFLICT_POLICIES:
            raise ValueError(
                "fail_closed.on_measure_conflict 只允许 "
                f"{'、'.join(sorted(ON_MEASURE_CONFLICT_POLICIES))}，当前值：{value}："
                "自由填写会让运行时无法判断该阻断还是该继续，"
                "口径冲突时继续分析会把结论建立在两套矛盾定义之上"
            )
        return value


class Profile(_ProfileSection):
    """一次编译得到的场景执行说明。

    这是 GET /v1/profiles/{profile_name} 的响应体，也是 cep compile 写出的
    文件内容。字段顺序即产物顺序，改字段等于改对外契约。

    属性:
        schema_version: 产物结构版本，当前固定为 1。
        profile_name: 场景名，与 Spec 的 metadata.name 一致。
        spec_version: 编译所用 Spec 的版本号。
        spec_hash: 编译所用 Spec 的规范化内容摘要，形如 sha256:加 64 位十六进制；
            与编译时刻无关，可用作 ETag 与变更检测的唯一依据。
        compiled_at: 编译时刻的 ISO 8601 字符串（带时区）；不参与 spec_hash。
        ttl_seconds: 产物有效期（秒），缺省 300，上限 900。
        stable_sections: 稳定段清单，来自 Spec 的 rendering.stable。
        tools: 只读工具清单，每个工具已固化场景级口径常量，并带上 Provider 的
            接入通道（channel）与接入参数（channel_config）。
        providers: 按 Provider 维度的接入视图，含用途、通道、权威性与权限模式。
        budget: Token 预算声明。
        policy: Spec 的 policy 原文，运行时按同一份治理策略执行。
        intent_rules: 供运行时本地解析意图的规则清单。
        turn_template: 轮次段渲染模板。
        fail_closed: 关键事实缺失与口径冲突时的固定动作。
        debug_fetch_endpoint: 仅调试用。只有当某 Provider 的 channel 为 http
            （只能经 CEP 代理读取）时才给出 /v1/providers/{id}/read 的地址，
            供本地 fixtures 调试；非 http 通道的 Provider 不会出现在这里。
    """

    schema_version: int = Field(
        default=PROFILE_SCHEMA_VERSION,
        description="产物结构版本，当前固定为 1",
    )
    profile_name: str = Field(min_length=1, description="场景名，与 Spec 的 metadata.name 一致")
    spec_version: str = Field(min_length=1, description="编译所用 Spec 的版本号")
    spec_hash: str = Field(
        description="编译所用 Spec 的规范化内容摘要，形如 sha256:加 64 位十六进制",
    )
    compiled_at: str = Field(description="编译时刻，ISO 8601 字符串，带时区")
    ttl_seconds: int = Field(
        default=DEFAULT_PROFILE_TTL_SECONDS,
        description=f"产物有效期（秒），缺省 {DEFAULT_PROFILE_TTL_SECONDS}，"
        f"上限 {MAX_PROFILE_TTL_SECONDS}",
    )
    stable_sections: list[StableSection] = Field(
        default_factory=list,
        description="稳定段清单，来自 Spec 的 rendering.stable",
    )
    tools: list[ProfileTool] = Field(
        default_factory=list,
        description="只读工具清单，每个工具已固化场景级口径常量并带接入通道",
    )
    providers: list[ProfileProvider] = Field(
        default_factory=list,
        description="按 Provider 维度的接入视图：用途、通道、权威性与权限模式",
    )
    budget: ProfileBudget = Field(description="Token 预算声明")
    policy: dict[str, Any] = Field(
        description="Spec 的 policy 原文，运行时按同一份治理策略执行",
    )
    intent_rules: list[ProfileIntentRule] = Field(
        default_factory=list,
        description="供运行时本地解析意图的规则清单",
    )
    turn_template: ProfileTurnTemplate = Field(description="轮次段渲染模板")
    fail_closed: ProfileFailClosed = Field(
        description="关键事实缺失与口径冲突时的固定动作",
    )
    debug_fetch_endpoint: str | None = Field(
        default=None,
        description=(
            "调试通道：这是调试通道，不是主链路。仅当某 Provider 的 channel 为 http"
            "（只能经 CEP 代理读取）时给出 /v1/providers/{id}/read 的地址，"
            "供本地 fixtures 调试；非 http 通道的 Provider 不会出现在这里"
        ),
    )

    @field_validator("schema_version")
    @classmethod
    def _check_schema_version(cls, value: int) -> int:
        """产物版本必须等于当前实现支持的版本。

        不做「大于等于」的宽松判断：运行时只认自己实现的这一版结构，更高的
        版本号意味着存在它不认识的字段，静默接受会让未知约束被忽略。
        """

        if value != PROFILE_SCHEMA_VERSION:
            raise ValueError(
                f"schema_version 必须为 {PROFILE_SCHEMA_VERSION}，当前值：{value}："
                "运行时只按本版本的字段结构解析产物，更高的版本号意味着存在它"
                "不认识的约束，静默接受会让未知字段被忽略"
            )
        return value

    @field_validator("spec_hash")
    @classmethod
    def _check_spec_hash(cls, value: str) -> str:
        """摘要必须是 sha256 加 64 位小写十六进制的固定形态。"""

        if not _SPEC_HASH_PATTERN.fullmatch(value):
            raise ValueError(
                f"spec_hash 必须形如 sha256:加 64 位小写十六进制，当前值：{value}："
                "摘要形态不稳定会让 ETag 比对与变更检测失效"
            )
        return value

    @field_validator("compiled_at")
    @classmethod
    def _check_compiled_at(cls, value: str) -> str:
        """编译时刻必须是可解析的 ISO 8601 字符串。"""

        try:
            datetime.fromisoformat(value)
        except ValueError as exc:
            raise ValueError(
                f"compiled_at 必须是 ISO 8601 格式，当前值：{value}："
                "不可解析的时间戳会让缓存过期判断失效"
            ) from exc
        return value

    @field_validator("ttl_seconds")
    @classmethod
    def _check_ttl_seconds(cls, value: int) -> int:
        """有效期必须落在 1 到 900 秒之间。"""

        if value <= 0:
            raise ValueError(
                f"ttl_seconds 必须为正整数，当前值：{value}："
                "0 或负数会让产物在生成瞬间即过期"
            )
        if value > MAX_PROFILE_TTL_SECONDS:
            raise ValueError(
                f"ttl_seconds 不能超过 {MAX_PROFILE_TTL_SECONDS}，当前值：{value}："
                "过长的缓存会让撤权与配置变更延迟生效"
            )
        return value
