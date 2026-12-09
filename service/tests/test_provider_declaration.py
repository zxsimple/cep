"""Provider 注册声明（config/providers）的装载与直连字段校验测试。

覆盖 P2-1 的三条硬要求：
    - 四份真实注册声明都能装载，新增的 direct_endpoint 与 auth_mode 被正确读出；
    - 不写这两个字段时取默认值（direct_endpoint 为空、auth_mode 为 token）且不报错；
    - direct_endpoint 写成非 http/https 的地址时在装载阶段就报错，且报错说明
      「这是给 Agent 直连用的地址，必须是完整 URL」——不能留到运行期连不上才发现。

覆盖需求一的接入通道声明（channel 与 channel_config）：
    - 四份真实声明分别声明 mcp 与 skill 通道，且接入参数被正确读出；
    - 不写 channel 时缺省 http，行为与改造前一致；
    - mcp 的 transport 缺失、stdio 缺 command、http 缺 url，skill 的 name 与 path
      都缺，cli 缺 command，以及通道取值写错，都必须在装载阶段报错；
    - 报错必须说清「这是给 Agent 运行时接入用的描述」并指出缺哪个键。

全部用例真跑：真实 config 目录与真实 YAML，不 mock 解析与 pydantic 校验。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from pathlib import Path

import pytest
import yaml

from cep.core.types import EvidenceAuthority
from cep.provider import (
    DEFAULT_AUTH_MODE,
    ProviderDeclaration,
    ProviderDeclarationRegistry,
    ProviderError,
    ProviderRegistry,
)
from cep.provider.declaration import (
    DEFAULT_PROVIDER_CHANNEL,
    MCP_TRANSPORTS,
    PROVIDER_CHANNELS,
)

#: 四份真实注册声明应有的 provider_id，与 config/providers 下的文件一一对应。
EXPECTED_PROVIDER_IDS: tuple[str, ...] = ("metric_platform", "ontology", "openviking", "rag")

#: 直连端点的统一形态：端口与 CEP 服务默认端口 8010 一致。
EXPECTED_ENDPOINT_PREFIX: str = "http://127.0.0.1:8010/v1/providers/"

#: 一份最小合法声明，用例在其上叠加待测字段。
BASE_DECLARATION: dict[str, object] = {
    "provider_id": "metric_platform",
    "type": "metric",
    "endpoint_ref": "env:METRIC_PLATFORM_ENDPOINT",
    "owner": "指标平台团队",
    "version": "v2.3",
    "authority": "authoritative",
    "sensitivity": "internal",
}


def _write_declaration(root: Path, payload: dict[str, object], *, name: str = "p.yaml") -> Path:
    """把一份注册声明写进临时 providers 目录，并返回文件路径。

    参数:
        root: 临时 providers 目录，不存在时由本函数创建。
        payload: 声明内容。
        name: 文件名。

    返回:
        写入的文件路径。
    """

    root.mkdir(parents=True, exist_ok=True)
    path = root / name
    path.write_text(
        yaml.safe_dump(payload, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    return path


def _declaration_payload(**overrides: object) -> dict[str, object]:
    """在最小合法声明上叠加待测字段，避免每个用例重复抄一遍必填项。"""

    payload = dict(BASE_DECLARATION)
    payload.update(overrides)
    return payload


# -- 真实配置：四份声明被正确装载 ------------------------------------------


def test_all_declarations_load_with_direct_fields(config_dir: Path) -> None:
    """四份真实注册声明必须全部装载成功，且直连字段被正确读出。

    直连端点是运行时拼请求的地址，读错一位就是一次连不上的取数；因此这里
    逐份断言端点形态（协议、端口、路径尾段）与鉴权方式，而不是只看「装载没抛错」。
    """

    registry = ProviderDeclarationRegistry.from_config(config_dir)
    registry.load_all()

    assert registry.ids() == list(EXPECTED_PROVIDER_IDS)
    for provider_id in EXPECTED_PROVIDER_IDS:
        declaration = registry.get(provider_id)
        assert declaration.provider_id == provider_id
        assert declaration.auth_mode == DEFAULT_AUTH_MODE == "token"
        assert declaration.direct_endpoint == (
            f"{EXPECTED_ENDPOINT_PREFIX}{provider_id}/read"
        )
        # 旧字段必须照旧读出：新增直连字段不能顺手改变治理信息的解析口径。
        assert declaration.acl_mode == "provider_side"
        assert declaration.endpoint_ref.startswith("env:")


def test_declarations_expose_authority_matching_provider_impl(config_dir: Path) -> None:
    """注册声明里的权威性必须与 Config 侧声明一致，且新增字段不干扰枚举解析。

    authority 参与口径冲突裁决，一旦解析退化成字符串或取到错误枚举值，
    Manifest 里的来源等级就会与实际不符。
    """

    registry = ProviderDeclarationRegistry.from_config(config_dir)
    registry.load_all()

    assert registry.get("metric_platform").authority is EvidenceAuthority.AUTHORITATIVE
    assert registry.get("ontology").authority is EvidenceAuthority.AUTHORITATIVE
    assert registry.get("rag").authority is EvidenceAuthority.OFFICIAL
    assert registry.get("openviking").authority is EvidenceAuthority.OFFICIAL
    assert registry.get("openviking").access == "read_only"


def test_provider_registry_exposes_declarations(provider_registry: ProviderRegistry) -> None:
    """装配链必须能拿到注册声明，供运行时编译直连 Profile。

    声明与夹具是两层：夹具证明有数据源，声明决定运行时怎么访问。装配链只暴露
    夹具、拿不到声明时，运行时只能退回过 CEP 代理，直连等于没配上。
    """

    declarations = provider_registry.declarations
    assert sorted(declarations) == list(EXPECTED_PROVIDER_IDS)
    metric = provider_registry.declaration("metric_platform")
    assert metric is not None
    assert metric.direct_endpoint == f"{EXPECTED_ENDPOINT_PREFIX}metric_platform/read"
    # 未登记的 provider 只表示不支持直连，不是错误状态。
    assert provider_registry.declaration("not_registered") is None


# -- 可选项缺省：不写新字段也能正常装载 ------------------------------------


def test_missing_direct_fields_fall_back_to_defaults(tmp_path: Path) -> None:
    """不写 direct_endpoint 与 auth_mode 时取默认值且不报错。

    这是「不配置也必须能正常工作」的底线：旧配置一份没改，装载仍然成功，
    direct_endpoint 为 None（不支持直连，回落到经 CEP 代理取数），
    auth_mode 为 token（漏配时按需要凭证处理，默认值落在更严格的一侧）。
    """

    root = tmp_path / "providers"
    _write_declaration(root, _declaration_payload())

    registry = ProviderDeclarationRegistry(root)
    registry.load_all()

    declaration = registry.get("metric_platform")
    assert declaration.direct_endpoint is None
    assert declaration.auth_mode == "token"
    # 未声明的嵌套段落取模型默认值，不应因为缺省而报错。
    assert declaration.health.timeout_ms == 3000
    assert declaration.contract.returns == "Fragment"


def test_empty_direct_endpoint_means_no_direct_access(tmp_path: Path) -> None:
    """direct_endpoint 留空串等价于不支持直连，不能当成非法配置。

    运维常见的「先占位后填值」写法是留空，若把空串判成错误，一份只想关掉直连
    的配置会被迫删除整行，反而更容易漏配 auth_mode。
    """

    root = tmp_path / "providers"
    _write_declaration(root, _declaration_payload(direct_endpoint="   ", auth_mode="none"))

    registry = ProviderDeclarationRegistry(root)
    registry.load_all()

    declaration = registry.get("metric_platform")
    assert declaration.direct_endpoint is None
    assert declaration.auth_mode == "none"


# -- 非法直连端点：装载阶段就拒绝 ------------------------------------------


@pytest.mark.parametrize(
    "bad_endpoint",
    [
        "ftp://127.0.0.1:8010/v1/providers/metric_platform/read",
        "/v1/providers/metric_platform/read",
        "127.0.0.1:8010/v1/providers/metric_platform/read",
        "http:///v1/providers/metric_platform/read",
    ],
)
def test_invalid_direct_endpoint_is_rejected(tmp_path: Path, bad_endpoint: str) -> None:
    """非完整 URL 的直连端点必须在装载阶段报配置错误，并说明这是直连地址。

    四种写法都曾在配置里出现过：别的协议、协议相对路径、漏协议、漏主机名。
    它们在 YAML 层面全部合法，只有运行期发起连接时才失败，因此错误信息必须
    直接点明「这是给 Agent 直连用的地址，必须是完整 URL」，让改配置的人不必
    去翻运行时日志才知道是哪个字段的问题。
    """

    root = tmp_path / "providers"
    path = _write_declaration(root, _declaration_payload(direct_endpoint=bad_endpoint))

    with pytest.raises(ProviderError) as caught:
        ProviderDeclarationRegistry(root).load_all()

    message = caught.value.message
    assert "direct_endpoint" in message
    assert "必须是完整 URL" in message
    assert "Agent 直连" in message
    # 报错必须可定位：文件路径与字段名同时出现。
    assert str(path) in message
    assert caught.value.provider_id == "metric_platform"


def test_invalid_auth_mode_is_rejected(tmp_path: Path) -> None:
    """auth_mode 只认 token 与 none，其它取值直接报错。

    取值拼错时运行时按字面比较会一直落到「不需要凭证」的默认分支，
    表现为直连请求被对端拒绝，而配置看起来完全正常。
    """

    root = tmp_path / "providers"
    _write_declaration(root, _declaration_payload(auth_mode="Token"))

    with pytest.raises(ProviderError) as caught:
        ProviderDeclarationRegistry(root).load_all()

    message = caught.value.message
    assert "auth_mode" in message
    assert "token" in message and "none" in message


def test_registry_load_all_surfaces_declaration_error(tmp_path: Path) -> None:
    """ProviderRegistry 的装载必须带上声明校验，坏直连端点不能进入运行时。

    validate 与 API 启动都走 ProviderRegistry.load_all，因此这一步是「配置
    评审阶段就能拦住拼错的端点」的唯一保证；夹具目录此时还不存在，说明声明
    校验确实先于夹具校验执行。
    """

    config_dir = tmp_path / "config"
    _write_declaration(
        config_dir / "providers",
        _declaration_payload(direct_endpoint="ftp://127.0.0.1:8010/v1/x"),
    )

    registry = ProviderRegistry(config_dir / "fixtures")
    with pytest.raises(ProviderError) as caught:
        registry.load_all()

    assert "必须是完整 URL" in caught.value.message
    assert registry.providers_root == config_dir / "providers"


def test_duplicate_provider_declaration_is_rejected(tmp_path: Path) -> None:
    """同一个 provider_id 出现两份声明必须报错。

    重复时按文件顺序取第一份，另一份的直连端点与鉴权方式会被静默丢弃——
    这类失配无法从任何成功日志里看出，只能在装载阶段拒绝。
    """

    root = tmp_path / "providers"
    _write_declaration(root, _declaration_payload(), name="a.yaml")
    _write_declaration(root, _declaration_payload(), name="b.yaml")

    with pytest.raises(ProviderError) as caught:
        ProviderDeclarationRegistry(root).load_all()

    assert "重复" in caught.value.message


def test_missing_providers_directory_is_not_an_error(tmp_path: Path) -> None:
    """声明目录缺失视为未配置直连，不报错。

    只走 CEP 代理的部署形态是合法的：此时没有任何 Provider 支持直连，
    运行时对每个来源都回落代理，不应该因为目录不存在而让服务起不来。
    """

    registry = ProviderDeclarationRegistry(tmp_path / "absent")
    registry.load_all()

    assert registry.ids() == []
    assert registry.declarations == {}


def test_declaration_model_defaults_are_stable() -> None:
    """程序内构造声明时，两个新字段的默认值必须与配置装载口径一致。

    运行时可能按 provider_id 现拼声明（例如测试替身），默认值不一致会让
    「配置装载」与「程序构造」两条路径对同一个 Provider 给出不同的访问方式。
    """

    declaration = ProviderDeclaration.model_validate(_declaration_payload())

    assert declaration.direct_endpoint is None
    assert declaration.auth_mode == "token"


def test_minimal_legacy_declaration_still_loads(tmp_path: Path) -> None:
    """只登记 provider_id 与 type 的最小声明必须照旧装载成功。

    改造前 config/providers 下只做 YAML 语法校验，这类最小声明是合法形态
    （配对检查只读 provider_id）。本轮只收紧新增的直连字段，若顺手把原有字段
    改成必填，升级后这些配置会直接起不来——校验的半径不能扩到无关资产上。
    """

    root = tmp_path / "providers"
    path = root / "rag.yaml"
    root.mkdir(parents=True, exist_ok=True)
    path.write_text("provider_id: rag\ntype: rag\nowner: 测试组\n", encoding="utf-8")

    registry = ProviderDeclarationRegistry(root)
    registry.load_all()

    declaration = registry.get("rag")
    assert declaration.provider_id == "rag"
    assert declaration.direct_endpoint is None
    assert declaration.auth_mode == "token"
    assert declaration.endpoint_ref is None
    assert declaration.authority is None


# -- 接入通道：四份真实声明各声明了什么 --------------------------------------
#
# 需求一：真实的 Provider 是以 MCP server、本地 Skill 或 CLI 命令提供访问能力的，
# CEP 下发的应该是「怎么接」而不是「代取数的 HTTP 端点」。因此配置文件里必须
# 写清通道与接入参数，运行时才能用宿主原生能力直接挂载。


def test_real_declarations_declare_channels(config_dir: Path) -> None:
    """四份真实声明分别声明 mcp 与 skill 通道，接入参数被正确读出。

    三个平台类 Provider 以 MCP server 接入（演示期共用同一个 server.js），
    记忆源以 Skill 接入；这里逐字断言接入参数，因为读错一位就是运行时挂载失败。
    同时断言路径保持相对：写死机器上的绝对路径会让 Profile 只能在编译机器上使用。
    """

    registry = ProviderDeclarationRegistry.from_config(config_dir)
    registry.load_all()

    for provider_id in ("metric_platform", "ontology", "rag"):
        declaration = registry.get(provider_id)
        assert declaration.channel == "mcp"
        config = declaration.channel_config
        assert config["transport"] == "stdio"
        assert config["command"] == "node"
        assert config["args"] == ["mcp-server/src/server.js"]
        # 接入参数里的路径必须保持相对，由运行时按自己的安装位置推导绝对路径。
        assert all(not str(item).startswith("/") for item in config["args"])

    skill = registry.get("openviking")
    assert skill.channel == "skill"
    assert skill.channel_config["name"] == "cep-timeliness-analysis"
    assert skill.channel_config["path"] == (
        "skills/cep-timeliness-analysis/SKILL.md"
    )
    # 直连端点保留为本地 fixtures 的调试通道，不再是这条 Provider 的主链路。
    assert skill.direct_endpoint == (
        "http://127.0.0.1:8010/v1/providers/openviking/read"
    )


def test_missing_channel_defaults_to_http(tmp_path: Path) -> None:
    """不写 channel 时缺省 http，行为与改造前一致。

    改造前 Provider 只有经 CEP 代理取数一条路径，漏写该字段时必须落到同一个
    语义上，而不是被默默当成「宿主可以直接挂载的 MCP server」。
    """

    root = tmp_path / "providers"
    _write_declaration(root, _declaration_payload())

    registry = ProviderDeclarationRegistry(root)
    registry.load_all()

    declaration = registry.get("metric_platform")
    assert declaration.channel == DEFAULT_PROVIDER_CHANNEL == "http"
    assert declaration.channel_config == {}
    # 直连字段的缺省值不受新增字段影响。
    assert declaration.direct_endpoint is None
    assert declaration.auth_mode == "token"


# -- 接入通道与接入参数必须匹配 ---------------------------------------------


def test_mcp_stdio_requires_command(tmp_path: Path) -> None:
    """channel=mcp 且 transport=stdio 时缺 command 必须报错。

    YAML 语法完全合法，配置评审看到的是一份完整声明；只有运行时真正去拉起
    子进程时才会失败，而那时失败信息落在运行时而不是配置评审里。
    """

    root = tmp_path / "providers"
    _write_declaration(
        root,
        _declaration_payload(channel="mcp", channel_config={"transport": "stdio"}),
    )

    with pytest.raises(ProviderError) as caught:
        ProviderDeclarationRegistry(root).load_all()

    message = caught.value.message
    assert "channel_config.command" in message
    assert "Agent 运行时接入用的描述" in message
    assert caught.value.provider_id == "metric_platform"


def test_mcp_http_requires_url(tmp_path: Path) -> None:
    """channel=mcp 且 transport=http 时缺 url 必须报错。"""

    root = tmp_path / "providers"
    _write_declaration(
        root,
        _declaration_payload(channel="mcp", channel_config={"transport": "http"}),
    )

    with pytest.raises(ProviderError) as caught:
        ProviderDeclarationRegistry(root).load_all()

    message = caught.value.message
    assert "channel_config.url" in message
    assert "Agent 运行时接入用的描述" in message


def test_mcp_requires_known_transport(tmp_path: Path) -> None:
    """channel=mcp 时 transport 必填且必须是 stdio 或 http。"""

    root = tmp_path / "providers"
    _write_declaration(
        root,
        _declaration_payload(channel="mcp", channel_config={"command": "node"}),
    )

    with pytest.raises(ProviderError) as caught:
        ProviderDeclarationRegistry(root).load_all()

    message = caught.value.message
    assert "channel_config.transport" in message
    for transport in MCP_TRANSPORTS:
        assert transport in message


def test_skill_requires_name_or_path(tmp_path: Path) -> None:
    """channel=skill 时 name 与 path 都缺必须报错。"""

    root = tmp_path / "providers"
    _write_declaration(root, _declaration_payload(channel="skill"))

    with pytest.raises(ProviderError) as caught:
        ProviderDeclarationRegistry(root).load_all()

    message = caught.value.message
    assert "channel_config.name" in message
    assert "channel_config.path" in message
    assert "Agent 运行时接入用的描述" in message


def test_cli_requires_command(tmp_path: Path) -> None:
    """channel=cli 时缺 command 必须报错。"""

    root = tmp_path / "providers"
    _write_declaration(
        root,
        _declaration_payload(
            channel="cli",
            channel_config={"args_template": ["--measure", "{measure}"]},
        ),
    )

    with pytest.raises(ProviderError) as caught:
        ProviderDeclarationRegistry(root).load_all()

    message = caught.value.message
    assert "channel_config.command" in message
    assert "Agent 运行时接入用的描述" in message


def test_invalid_channel_lists_allowed_values(tmp_path: Path) -> None:
    """channel 写错枚举时必须报错并列出全部允许取值。"""

    root = tmp_path / "providers"
    _write_declaration(
        root,
        _declaration_payload(channel="grpc", channel_config={"command": "node"}),
    )

    with pytest.raises(ProviderError) as caught:
        ProviderDeclarationRegistry(root).load_all()

    message = caught.value.message
    assert "channel 只能是" in message
    assert "grpc" in message
    for channel in PROVIDER_CHANNELS:
        assert channel in message
