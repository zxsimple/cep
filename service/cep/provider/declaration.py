"""Provider 注册声明（config/providers）的装载与校验。

背景（P2：Runtime 直连 Provider）：
    config/providers 下的每个 YAML 声明「某个 Provider 怎么访问」——端点引用、
    归属团队、权限模式、健康检查、返回契约。此前这些文件只被 yaml.safe_load
    做过语法检查，字段语义没有任何校验：键名拼错、端点写成相对路径，都等到
    Agent 真正取数时才以「连接失败」的形式暴露，而配置评审看到的是「文件存在」。

为什么这里要管直连端点：
    改造前每轮取数都要经 CEP 代理（/v1/tools/invoke），运行时与 CEP 强耦合。
    目标是把场景配置编译成 Profile 下发，由运行时自持执行。运行时要知道
    「这一路取数该打到哪个地址」，就必须有声明式的直连端点；两个字段都是
    可选的：留空即表示该 Provider 不支持直连，运行时回落到经 CEP 代理取数，
    因此未配置这两个字段的旧配置必须继续原样可用。

为什么非法端点必须在装载阶段拒绝：
    直连端点是运行时拼在 HTTP 客户端里的完整地址，CEP 不会替它补协议或主机名。
    写成 ftp:// 或 /v1/providers/x/read 这类相对路径时，配置本身能通过语法
    检查，直到运行时发起连接才失败，且失败信息落在运行时而不是配置评审里。
    因此这里要求「以 http:// 或 https:// 开头且带主机名」，报错时直接把
    「这是给 Agent 直连用的地址，必须是完整 URL」写进提示。

为什么还要声明接入通道（channel 与 channel_config）：
    真实的 Provider 不是 HTTP 端点，它可能以 MCP server、本地 Skill 或命令行
    工具的形式提供访问能力。把 Provider 当成 HTTP 端点由 CEP 代理取数
    （POST /v1/providers/{id}/read）只是一种调试通道，不是主链路。真正的
    能力供给是「给出接入方式，不代取数据」：Profile 把 MCP server 启动描述、
    Skill 路径或 CLI 命令原样下发给运行时，由宿主用原生能力直接接入。
    因此这两个字段描述的是「怎么接」，不是「数据从哪取」；channel 缺省取
    http，等价于改造前只能经 CEP 代理取数的行为，未写该字段的旧配置继续
    原样可用。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Final
from urllib.parse import urlsplit

import yaml
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    field_validator,
    model_validator,
)

from ..core.types import EvidenceAuthority, Sensitivity
from .errors import ProviderError

__all__ = [
    "AUTH_MODES",
    "CHANNEL_HTTP",
    "DEFAULT_AUTH_MODE",
    "DEFAULT_ACL_MODE",
    "DEFAULT_PROVIDER_CHANNEL",
    "DIRECT_ENDPOINT_SCHEMES",
    "MCP_TRANSPORTS",
    "PROVIDERS_DIRNAME",
    "PROVIDER_CHANNELS",
    "PROVIDER_DECLARATION_ID",
    "ProviderContract",
    "ProviderDeclaration",
    "ProviderDeclarationRegistry",
    "ProviderHealth",
]

#: 注册声明目录名。相对配置目录，与 fixtures、tools 等资产目录同级。
PROVIDERS_DIRNAME: Final[str] = "providers"

#: 注册声明文件缺少 provider_id 时用于报错的占位标识。
#:
#: provider_id 是错误归因的锚点（Manifest、监控标签都按它聚合），文件里读不到
#: 它时仍要给出一个稳定标识，避免错误对象没有归属。
PROVIDER_DECLARATION_ID: Final[str] = "provider_declaration"

#: 被识别为注册声明的文件后缀（大小写不敏感）。
DECLARATION_SUFFIXES: Final[tuple[str, ...]] = (".yaml", ".yml")

#: 直连端点允许出现的协议前缀。
#:
#: 只认这两种：直连取数走的是 HTTP 客户端，其余协议（ftp、file、相对路径）
#: 在运行时一定拼不出可用的请求，与其等到连接失败，不如在配置装载时就拒绝。
DIRECT_ENDPOINT_SCHEMES: Final[tuple[str, ...]] = ("http://", "https://")

#: 直连鉴权方式的合法取值。
#:
#: token 表示直连时需带 CEP 签发的 capability token（默认）；
#: none 表示该来源不校验凭证，仅用于内网只读的本地夹具类来源。
AUTH_MODES: Final[frozenset[str]] = frozenset({"token", "none"})

#: 直连鉴权方式的缺省值。
#:
#: 缺省取 token 而不是 none：漏配时按「需要凭证」处理，失败方向是请求被拒，
#: 而不是在没有凭证的情况下把取数请求发出到内网端点。默认值的安全侧必须是
#: 更严格的那一侧。
DEFAULT_AUTH_MODE: Final[str] = "token"

#: 权限模式的缺省值。
#:
#: provider_side 表示由提供方在服务端完成鉴权与行级过滤，平台侧不做二次裁剪，
#: 与现有全部注册声明一致。缺省值必须与现存配置的取值相同，否则漏写该字段的
#: 注册声明会改变鉴权语义。
DEFAULT_ACL_MODE: Final[str] = "provider_side"

#: Provider 接入通道的合法取值。
#:
#: 通道回答的是「Agent 运行时用哪种宿主原生能力接入这个提供方」：
#:     mcp    宿主以 MCP server 方式挂载，channel_config 给出启动或连接描述；
#:     skill  宿主以本地 Skill 方式接入，channel_config 给出 Skill 名称与路径；
#:     cli    宿主以命令行工具方式接入，channel_config 给出命令与参数模板；
#:     http   只能经 CEP 的 /v1/providers/{id}/read 代理取数（本地调试通道）。
#:
#: 取值是运行时按字面比较的契约，刻意不做大小写归一：把 MCP 静默接受成 mcp，
#: 会让「配置里写着 MCP、别的组件按 mcp 比较」这类不一致永远查不出来。
PROVIDER_CHANNELS: Final[tuple[str, ...]] = ("mcp", "skill", "cli", "http")

#: 接入通道的缺省值。
#:
#: 缺省取 http 而不是 mcp：改造前 Provider 只有经 CEP 代理取数这一条路径，
#: 漏写该字段时必须得到与改造前完全一致的行为——运行时回落到
#: /v1/providers/{id}/read，而不是被默默当成「宿主可以直接挂载的 MCP server」
#: （那会去启动一个并不存在的进程，失败信息离真正原因很远）。
DEFAULT_PROVIDER_CHANNEL: Final[str] = "http"

#: 只能经 CEP 代理取数的通道名。
#:
#: 该通道就是需求里保留的「本地 fixtures 调试通道」：Provider 没有 MCP、
#: Skill 或 CLI 接入方式时，运行时只能回落到 POST /v1/providers/{id}/read
#: 由 CEP 代取数据，它不是主链路。
CHANNEL_HTTP: Final[str] = "http"

#: channel 为 mcp 时 transport 的合法取值。
#:
#: stdio 表示由宿主拉起子进程（用 command 与 args 描述），
#: http 表示连接已有地址（用 url 描述）。两种形态的必填键不同，
#: 因此 transport 本身必须显式声明，不能由运行时猜。
MCP_TRANSPORTS: Final[tuple[str, ...]] = ("stdio", "http")

#: 接入描述字段的统一提示语。
#:
#: 每个与通道配置相关的报错都带上这句话：channel_config 的键名是运行时与
#: 配置维护人之间的约定，报错时只说「缺少 url」而不说「这是给 Agent 运行时
#: 接入用的描述」，维护人很容易把它当成一份普通的元数据而不是可执行的接入方式。
_CHANNEL_CONFIG_HINT: Final[str] = "channel_config 是给 Agent 运行时接入用的描述"


class ProviderHealth(BaseModel):
    """健康检查与重试声明。

    属性:
        timeout_ms: 单次调用超时（毫秒），必须为正：0 或负数在运行时会表现为
            「立即超时」，看起来像下游不可用而不是配置写错。
        retries: 重试次数，允许为 0（不重试）；负数无意义，直接拒绝。
    """

    model_config = ConfigDict(extra="forbid")

    timeout_ms: int = Field(
        default=3000,
        gt=0,
        description="单次调用超时（毫秒），必须为正",
    )
    retries: int = Field(
        default=1,
        ge=0,
        description="重试次数，允许为 0",
    )


class ProviderContract(BaseModel):
    """返回契约声明。

    属性:
        returns: 返回的数据形状，MVP 阶段统一为 Fragment。
        provenance_fields: 用于溯源与冲突裁决的出处字段名。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    returns: str = Field(
        default="Fragment",
        description="返回的数据形状，MVP 阶段统一为 Fragment",
    )
    provenance_fields: list[str] = Field(
        default_factory=list,
        description="用于溯源与冲突裁决的出处字段名",
    )

    @field_validator("provenance_fields")
    @classmethod
    def _check_provenance_fields(cls, value: list[str]) -> list[str]:
        """出处字段名不允许空串。

        空串既不会命中任何字段，也不会报错，表现为「声明了溯源却没记下来」，
        属于最难排查的静默失效，因此在装载阶段直接拒绝。
        """

        blanks = [index for index, item in enumerate(value) if not item.strip()]
        if blanks:
            raise ValueError(
                "provenance_fields 不允许空字符串，第 "
                f"{'、'.join(str(index + 1) for index in blanks)} 项为空："
                "空字段名不会命中任何溯源字段，表现为声明了溯源却查不到出处"
            )
        return value


class ProviderDeclaration(BaseModel):
    """一个 Provider 的注册声明，对应 config/providers 下的一份 YAML。

    字段分三组：原有字段（如何访问、治理信息、返回契约）、P2 新增的两个
    直连字段，以及本轮新增的两个接入通道字段。新增字段全部可选，缺省时
    行为与改造前一致。

    为什么原有字段仍是可选：
        改造前这些文件只被 yaml.safe_load 做过语法检查，字段缺失是常态（例如
        只登记 provider_id 与 type 的最小声明）。本轮的目标是给直连端点加校验，
        不是收紧既有声明；把原有字段一并改成必填，会让「本来能跑的配置」在
        升级后直接起不来，属于把校验的半径扩到无关资产上。因此原有字段保持
        与改造前一致的宽松度：写了就按类型与语义校验，不写就取默认值或 None。
        真正被收紧的只有 direct_endpoint 与 auth_mode——它们此前不存在，
        不存在兼容负担，而写错一次的代价是一次连不上的取数。

    为什么 channel 与 channel_config 缺省时仍然完全兼容：
        channel 缺省取 http，与改造前「只能经 CEP 代理取数」的行为逐字对应；
        channel_config 缺省为空字典，表示没有额外接入描述。两者都不写时，
        运行时看到的仍是改造前的那一份声明。

    属性:
        provider_id: 提供方标识，全链路（Spec、路由、Manifest）使用的稳定标识。
        type: 提供方类型，例如 metric、ontology、rag、memory。
        endpoint_ref: 端点引用，只写环境变量名（形如 env:XXX_ENDPOINT），
            运行时解析，配置文件本身不含任何密钥。
        owner: 归属团队，用于故障定责与变更通知。
        version: 提供方接口版本，参与 Manifest 溯源与口径冲突裁决。
        authority: 权威性，authoritative 为最高等级。
        sensitivity: 敏感度，沿数据血缘继承。
        acl_mode: 权限模式，provider_side 表示由提供方在服务端完成鉴权与过滤。
        health: 健康检查与重试声明。
        contract: 返回契约声明。
        access: 访问能力，例如 openviking 的 read_only。
        direct_endpoint: 直连端点，形如
            http://127.0.0.1:8010/v1/providers/metric_platform/read。
            None 表示该 Provider 不支持直连，运行时回落到经 CEP 代理取数。
            该端点只保留为本地 fixtures 的调试通道，不再是主链路。
        auth_mode: 直连鉴权方式，token 或 none，缺省为 token；token 表示
            直连时需带 CEP 签发的 capability token。
        channel: 接入通道，mcp、skill、cli 或 http，缺省为 http。它回答的是
            「Agent 运行时用哪种宿主原生能力接入这个提供方」，不是「数据从哪取」。
        channel_config: 与 channel 对应的接入描述，自由字典但有结构约定：
            mcp 用 transport（stdio 配 command/args/env，http 配 url），
            skill 用 name 与 path 至少一项，cli 用 command（可选
            args_template 与 stdin_template）。http 时可为空。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    provider_id: str = Field(
        description="提供方标识，全链路使用的稳定标识",
    )
    type: str | None = Field(
        default=None,
        description="提供方类型，例如 metric、ontology、rag、memory",
    )
    endpoint_ref: str | None = Field(
        default=None,
        description="端点引用，只写环境变量名，运行时解析",
    )
    owner: str | None = Field(
        default=None,
        description="归属团队，用于故障定责与变更通知",
    )
    version: str | None = Field(
        default=None,
        description="提供方接口版本，参与 Manifest 溯源与口径冲突裁决",
    )
    authority: EvidenceAuthority | None = Field(
        default=None,
        description="权威性：authoritative 为最高等级，检索片段不得替代",
    )
    sensitivity: Sensitivity | None = Field(
        default=None,
        description="敏感度，沿数据血缘向下游继承",
    )
    acl_mode: str = Field(
        default=DEFAULT_ACL_MODE,
        description="权限模式，provider_side 表示由提供方在服务端鉴权与过滤",
    )
    health: ProviderHealth = Field(
        default_factory=ProviderHealth,
        description="健康检查与重试声明",
    )
    contract: ProviderContract = Field(
        default_factory=ProviderContract,
        description="返回契约声明",
    )
    access: str | None = Field(
        default=None,
        description="访问能力，例如只读来源的 read_only",
    )
    direct_endpoint: str | None = Field(
        default=None,
        description=(
            "直连端点完整 URL；留空表示不支持直连，运行时回落到经 CEP 代理取数"
        ),
    )
    auth_mode: str = Field(
        default=DEFAULT_AUTH_MODE,
        description="直连鉴权方式：token（需带 CEP 签发的 capability token）或 none",
    )
    channel: str = Field(
        default=DEFAULT_PROVIDER_CHANNEL,
        description=(
            "接入通道：mcp、skill、cli 或 http；http 表示只能经 CEP 代理取数"
            "（本地 fixtures 调试通道），缺省 http 与改造前行为一致"
        ),
    )
    channel_config: dict[str, Any] = Field(
        default_factory=dict,
        description=(
            "与 channel 对应的接入描述：mcp 用 transport（stdio 配 command/args/env，"
            "http 配 url），skill 用 name 与 path，cli 用 command 与可选模板；"
            "http 时可为空"
        ),
    )

    @field_validator("provider_id")
    @classmethod
    def _check_provider_id(cls, value: str) -> str:
        """provider_id 必须非空。

        它是全链路（Spec、路由、Manifest）唯一的连接键，也是错误归因的锚点；
        空值会让下游拿到空标识却照常运行，表现为「明明配了却查不到这个来源」。
        """

        if not value:
            raise ValueError(
                "provider_id 不能为空：注册声明是全链路（Spec、路由、Manifest）"
                "读取提供方信息的唯一出处，留空会让下游拿到空标识却照常运行"
            )
        return value

    @field_validator("type", "endpoint_ref", "owner", "version", "acl_mode")
    @classmethod
    def _check_optional_non_empty(cls, value: str | None) -> str | None:
        """可选文本字段：允许缺省，但不允许写成空串。

        缺省与空串是两回事：缺省表示「这份声明没登记该信息」，空串表示
        「登记了一个空值」，后者会让下游拿到空 owner 或空版本号并照常记账，
        在 Manifest 里表现为一条没有归属的溯源记录。
        """

        if value is None:
            return None
        if not value:
            raise ValueError(
                "该字段要么省略，要么写具体取值，不允许写成空串：空值会在"
                "Manifest 里留下一条看似有值、实际无内容的记录"
            )
        return value

    @field_validator("endpoint_ref")
    @classmethod
    def _check_endpoint_ref(cls, value: str | None) -> str | None:
        """端点引用必须写成 env: 前缀的环境变量名。

        直接写明文地址会让配置文件变成一处可被读取的访问入口；更要紧的是，
        一旦允许明文地址，凭证或内网拓扑就会随配置仓库扩散。唯一的例外是
        P2 新增的 direct_endpoint（运行时直连用的公开地址），它是一条独立字段，
        不复用这条引用。
        """

        if value is None:
            return None
        if not value.startswith("env:"):
            raise ValueError(
                f"endpoint_ref 必须写成 env:前缀的环境变量名，当前值：{value}："
                "本字段只登记「端点从哪个环境变量取」，不承载明文地址，"
                "明文地址请走 direct_endpoint 字段"
            )
        if not value[len("env:") :].strip():
            raise ValueError(
                f"endpoint_ref 只写了 env: 前缀但没有变量名，当前值：{value}："
                "运行时无法解析出任何端点"
            )
        return value

    @field_validator("direct_endpoint", mode="before")
    @classmethod
    def _check_direct_endpoint(cls, value: Any) -> Any:
        """校验直连端点：留空合法，写了就必须是带主机名的完整 URL。

        留空的两种写法（不写该键、写成空串）都归一成 None，含义是「该 Provider
        不支持直连」；写成 null 同样视为留空。其余情况一律要求以 http:// 或
        https:// 开头并带主机名：运行时不会替它补协议或主机名，写成相对路径
        或别的协议会在真正发起连接时才失败，而那时配置评审早已结束。

        参数:
            value: 原始输入值；None、空串与非字符串都按语义分别处理。

        返回:
            归一化后的值：None 或去掉首尾空白后的完整 URL 字符串。

        异常:
            ValueError: 值不是字符串，或不是带主机名的 http/https 完整 URL。
        """

        if value is None:
            return None
        if not isinstance(value, str):
            raise ValueError(
                "direct_endpoint 必须是字符串形式的完整 URL，"
                f"当前类型：{type(value).__name__}："
                "该字段会被运行时直接拼进 HTTP 请求，非字符串无法作为地址使用"
            )

        text = value.strip()
        if not text:
            return None

        if any(character.isspace() for character in text):
            raise ValueError(
                "direct_endpoint 不允许包含空白字符，当前值："
                f"{text!r}：该字段是给 Agent 直连用的地址，必须是完整 URL，"
                "带空白的地址会让运行时请求行被截断，表现为连接到一个错误的主机"
            )

        if not text.lower().startswith(DIRECT_ENDPOINT_SCHEMES):
            raise ValueError(
                "direct_endpoint 是给 Agent 直连用的地址，必须是完整 URL"
                "（以 http:// 或 https:// 开头），当前值："
                f"{text}。运行时不会为它补协议或主机名，写成相对路径或其它协议"
                "会在直连取数时才以连接失败的形式暴露，因此必须在配置装载阶段拒绝"
            )

        if not urlsplit(text).netloc:
            raise ValueError(
                "direct_endpoint 是给 Agent 直连用的地址，必须是完整 URL"
                "（含主机名，形如 "
                "http://127.0.0.1:8010/v1/providers/metric_platform/read），"
                f"当前值：{text} 缺少主机名。只有协议没有主机名的地址在运行时"
                "无法定位到任何服务"
            )

        return text

    @field_validator("auth_mode")
    @classmethod
    def _check_auth_mode(cls, value: str) -> str:
        """直连鉴权方式只能是 token 或 none。

        不做大小写归一：配置取值是运行时按字面比较的契约，把 Token 静默接受
        会让「配置文件写着 Token、别的组件按 token 比较」这类不一致永远查不出来。
        """

        if value not in AUTH_MODES:
            allowed = "、".join(sorted(AUTH_MODES))
            raise ValueError(
                f"auth_mode 只能是 {allowed} 之一，当前值：{value}："
                "token 表示直连时需带 CEP 签发的 capability token，"
                "none 表示该来源不校验凭证"
            )
        return value

    @field_validator("channel")
    @classmethod
    def _check_channel(cls, value: str) -> str:
        """接入通道必须落在固定词表内。

        通道决定运行时用哪种宿主原生能力接入提供方，写错一个字母就意味着
        运行时接不上这个来源；而运行时的失败信息只会是「连不上」，
        不会告诉你「配置文件里这个词拼错了」。因此必须在装载阶段拒绝，
        并把允许取值直接列出来。
        """

        if value not in PROVIDER_CHANNELS:
            allowed = "、".join(PROVIDER_CHANNELS)
            raise ValueError(
                f"channel 只能是 {allowed} 之一，当前值：{value}："
                "channel 说明 Agent 运行时用哪种宿主原生能力接入该提供方"
                "（MCP server、本地 Skill、命令行工具，或只能经 CEP 代理取数的 http），"
                "非法取值会让运行时接不上这个提供方"
            )
        return value

    @model_validator(mode="after")
    def _check_channel_config(self) -> ProviderDeclaration:
        """channel 与 channel_config 必须互相匹配。

        两种字段分开声明时最容易出现的错法是「写了通道却漏了必填键」：
        YAML 语法完全合法，配置评审看到的是一份完整的接入声明，直到运行时
        spawn 子进程或读 Skill 文件时才失败。因此这里按通道逐项校验必填键，
        报错时统一说明「这是给 Agent 运行时接入用的描述」，并指出缺哪个键。

        返回:
            通过校验的声明自身。

        异常:
            ValueError: 当前通道的必填接入键缺失或为空。
        """

        channel = self.channel
        config = self.channel_config

        if channel == CHANNEL_HTTP:
            # http 是调试通道：数据由 CEP 代取，不需要任何接入参数。
            return self

        if channel == "mcp":
            raw_transport = config.get("transport")
            transport = (
                raw_transport.strip()
                if isinstance(raw_transport, str) and raw_transport.strip()
                else ""
            )
            allowed = "、".join(MCP_TRANSPORTS)
            if transport not in MCP_TRANSPORTS:
                raise ValueError(
                    "channel 为 mcp 时 channel_config.transport 必填且只能是 "
                    f"{allowed} 之一，当前值：{raw_transport!r}："
                    f"{_CHANNEL_CONFIG_HINT}，缺了 transport 时运行时不知道"
                    "应该拉起子进程（stdio）还是连接已有地址（http）"
                )
            if transport == "stdio":
                _require_channel_config_text(config, "command", channel)
            else:
                _require_channel_config_text(config, "url", channel)
            return self

        if channel == "skill":
            has_name = _has_channel_config_text(config, "name")
            has_path = _has_channel_config_text(config, "path")
            if not has_name and not has_path:
                raise ValueError(
                    "channel 为 skill 时 channel_config.name 与 channel_config.path "
                    f"至少要给一个：{_CHANNEL_CONFIG_HINT}，两者都缺时宿主既"
                    "无法发现 Skill，也无法按路径加载"
                )
            return self

        if channel == "cli":
            _require_channel_config_text(config, "command", channel)
            return self

        # 其余取值已被 channel 字段校验器拒绝，这里不会到达。
        return self


def _has_channel_config_text(config: dict[str, Any], key: str) -> bool:
    """判断接入描述里的某个键是否给了非空字符串。

    参数:
        config: 接入描述字典。
        key: 待检查的键名。

    返回:
        该键存在且去空白后非空时为 True。
    """

    value = config.get(key)
    return isinstance(value, str) and bool(value.strip())


def _require_channel_config_text(config: dict[str, Any], key: str, channel: str) -> str:
    """要求接入描述里的某个键给出非空字符串。

    参数:
        config: 接入描述字典。
        key: 必填键名。
        channel: 当前通道，用于拼装可定位的错误信息。

    返回:
        去掉首尾空白后的取值。

    异常:
        ValueError: 该键缺失、不是字符串或为空白。
    """

    if not _has_channel_config_text(config, key):
        raise ValueError(
            f"channel 为 {channel} 时 channel_config.{key} 必填，"
            f"当前值：{config.get(key)!r}：{_CHANNEL_CONFIG_HINT}，"
            f"缺少 {key} 时宿主无法启动或连接到该提供方"
        )
    value = config[key]
    return value.strip()


def _format_validation_lines(exc: ValidationError) -> list[str]:
    """把 pydantic 校验错误逐条格式化为中文可读的行。

    每条同时保留字段定位与说明：只有说明无法定位到具体字段，只有定位看不出
    为什么错，两者合起来使用者才能直接动手修改。

    参数:
        exc: pydantic 抛出的 ValidationError。

    返回:
        每条形如「  - 字段路径：错误说明」的字符串列表。
    """

    lines: list[str] = []
    for error in exc.errors():
        location = ".".join(str(part) for part in error.get("loc", ()))
        location = location or "<root>"
        lines.append(f"  - {location}：{error.get('msg', '')}")
    return lines


def load_declaration(path: Path) -> ProviderDeclaration:
    """读取并校验一份注册声明。

    参数:
        path: 注册声明文件路径。

    返回:
        通过校验的声明模型。

    异常:
        ProviderError: 文件不可读、YAML 非法、顶层不是映射或字段校验未通过。
    """

    path = Path(path)

    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise ProviderError(
            PROVIDER_DECLARATION_ID,
            f"Provider 注册声明无法读取：{path}（{exc.strerror or exc}）",
            cause=exc,
        ) from exc

    try:
        payload: Any = yaml.safe_load(text)
    except yaml.YAMLError as exc:
        raise ProviderError(
            PROVIDER_DECLARATION_ID,
            f"Provider 注册声明不是合法的 YAML：{path}\n  解析器信息：{exc}",
            cause=exc,
        ) from exc

    if not isinstance(payload, dict):
        raise ProviderError(
            PROVIDER_DECLARATION_ID,
            f"Provider 注册声明顶层必须是映射（形如 key: value）：{path}，"
            f"实际解析结果为 {type(payload).__name__}。"
            "空文件或只含列表的 YAML 无法声明 provider_id 与访问方式",
        )

    raw_provider_id = payload.get("provider_id")
    provider_id = (
        raw_provider_id.strip()
        if isinstance(raw_provider_id, str) and raw_provider_id.strip()
        else PROVIDER_DECLARATION_ID
    )

    try:
        declaration = ProviderDeclaration.model_validate(payload)
    except ValidationError as exc:
        lines = _format_validation_lines(exc)
        raise ProviderError(
            provider_id,
            f"Provider 注册声明校验失败：{path}（共 {len(lines)} 处错误）\n"
            + "\n".join(lines)
            + "\n非法注册声明不允许进入运行时：直连端点写错时运行时会在取数阶段"
            "才连接失败，配置评审看到的却只是「文件存在」。"
            "请按提示修正后重新装载。",
            cause=exc,
        ) from exc

    return declaration


class ProviderDeclarationRegistry:
    """config/providers 下全部注册声明的装载器。

    与 ProviderRegistry 的分工：
        ProviderRegistry 装配的是「取数实现」（夹具在哪、谁来取数）；
        本类装载的是「访问声明」（端点、鉴权方式、健康检查）。
        两者都以 provider_id 为键，装配链先确认声明合法，再确认数据源存在。

    属性:
        _providers_root: 注册声明目录。
        _declarations: provider_id 到声明的映射，按路径升序插入。
        _loaded: 是否完成过一次成功装载。
    """

    def __init__(self, providers_root: Path) -> None:
        """记录目录，不做任何文件 IO。

        与 cep.catalog 的各装载器一致：构造只记路径，load_all 才读盘，
        因此测试可以只为「构造」准备磁盘状态而不必真写文件。
        """

        self._providers_root: Path = Path(providers_root)
        self._declarations: dict[str, ProviderDeclaration] = {}
        self._loaded: bool = False

    @classmethod
    def from_config(cls, config_dir: Path) -> ProviderDeclarationRegistry:
        """按配置目录构造装载器，声明目录固定为 config_dir/providers。"""

        return cls(Path(config_dir) / PROVIDERS_DIRNAME)

    def __repr__(self) -> str:
        """调试表示：带上声明目录与已装载的条数。"""

        return (
            f"<{type(self).__name__} providers_root={str(self._providers_root)!r} "
            f"loaded={self._loaded} declarations={len(self._declarations)}>"
        )

    @property
    def providers_root(self) -> Path:
        """注册声明目录，用于报错定位与调试。"""

        return self._providers_root

    @property
    def loaded(self) -> bool:
        """是否已完成装载。未装载时 get 与 ids 会自动补一次装载。"""

        return self._loaded

    @property
    def declarations(self) -> dict[str, ProviderDeclaration]:
        """全部已装载声明的浅拷贝，按 provider_id 升序。

        返回拷贝而不是内部映射：调用方按需读取字段，但不应该能改写装载结果。
        """

        if not self._loaded:
            self.load_all()
        return {
            provider_id: self._declarations[provider_id]
            for provider_id in sorted(self._declarations)
        }

    def load_all(self) -> None:
        """装载目录下的全部注册声明。

        目录不存在时视为「该部署不声明任何访问方式」：配置层把 providers 目录
        当作可选资产，缺少它时 Spec 的 provider 引用会由交叉引用校验单独报错，
        因此这里不重复制造失败。

        异常:
            ProviderError: 单份声明不可读、YAML 非法、字段校验失败，或同一
                provider_id 出现两份声明。
        """

        root = self._providers_root
        if not root.is_dir():
            self._declarations = {}
            self._loaded = True
            return

        candidates = sorted(
            (
                candidate
                for candidate in root.rglob("*")
                if candidate.is_file()
                and candidate.suffix.lower() in DECLARATION_SUFFIXES
            ),
            key=lambda candidate: str(candidate),
        )

        declarations: dict[str, ProviderDeclaration] = {}
        for path in candidates:
            declaration = load_declaration(path)
            existing = declarations.get(declaration.provider_id)
            if existing is not None:
                raise ProviderError(
                    declaration.provider_id,
                    f"Provider 注册声明重复：{path} 与另一份声明使用了同一个 "
                    f"provider_id {declaration.provider_id}。"
                    "同一提供方只能有一份声明，重复时按文件顺序取第一份，"
                    "另一份的直连端点与鉴权方式会被静默丢弃",
                )
            declarations[declaration.provider_id] = declaration

        # 先构建完整新快照再原子替换：任一份声明非法都不留下「装载了一半」
        # 的可用状态，与 ProviderRegistry 的装载语义一致。
        self._declarations = declarations
        self._loaded = True

    def get(self, provider_id: str) -> ProviderDeclaration:
        """按 provider_id 取声明。

        参数:
            provider_id: 提供方标识。

        返回:
            已装载的声明模型。

        异常:
            ProviderError: 该 provider_id 没有对应的注册声明。
        """

        if not self._loaded:
            self.load_all()

        declaration = self._declarations.get(provider_id)
        if declaration is None:
            registered = "、".join(sorted(self._declarations)) or "（无）"
            raise ProviderError(
                provider_id,
                f"Provider 注册声明不存在：{provider_id}。"
                f"已声明：{registered}。"
                f"请确认 {self._providers_root} 下存在 provider_id 为该值的文件；"
                "运行时若拿不到直连端点，只能回落到经 CEP 代理取数",
            )
        return declaration

    def ids(self) -> list[str]:
        """返回全部已声明 provider_id，按名字升序。

        升序而不是装载顺序：调用方（日志、校验报告）需要可复现的清单。
        """

        if not self._loaded:
            self.load_all()
        return sorted(self._declarations)
