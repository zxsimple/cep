"""CEP 平台 FastAPI 应用的装配入口（cep.api.app）。

本模块只做装配，不做业务：把六类配置资产装进流水线、把夹具装进 Provider 注册表、
把账本读写器指向配置声明的目录，然后注册异常处理器与路由。任何一次装配失败都
直接抛错（由 CEPError 携带可定位的路径与修正提示），不做「缺一部分也能跑」的
降级——配置资产是流水线的唯一事实来源，缺件运行只会把错误推迟到某个具体请求上，
并表现为静默的上下文缺失。

三段对外描述里必须说清的三件事（它们写进 OpenAPI，客户端第一个看到）：

    1. 能力供给模式：CEP 不预取业务数据塞进上下文，而是下发只读工具与口径约束，
       Agent 主模型在需要时经 /v1/tools/invoke 取回自带出处的证据；
    2. Engine 不自算 token：预算只声明 Spec 的上限，实测用量只能由 Runtime 或
       模型网关回写 /v1/manifests/{manifest_id}/runtime-usage；
    3. 鉴权为 MVP 降级方案：身份经 X-CEP-Principal 请求头传递，缺失即 AUTH_INVALID，
       请求体不接受任何身份字段；真实凭证体系在 W5 接入 DSH 时替换。

为什么模块级 app 固定为 None：
    装配会读配置目录。若在 import 时自动装配，任何一次「只是想 import 一个符号」
    的场合（测试收集、脚本探针、OpenAPI 导出）都会因为配置问题而失败，且失败点
    与真实调用点相距很远。因此这里只给工厂，不给实例；uvicorn 用 --factory 参数
    在生产启动时调用它。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Final

from fastapi import FastAPI

from ..core.errors import CEPError, CEPErrorCode
from ..manifest import ManifestReader, ManifestWriter
from ..pipeline import CONFIG_FILENAME, ContextPipeline
from ..provider import ProviderRegistry
from ..spec import LoadError, load_config
from .deps import AppState, STATE_ATTR
from .errors import register_exception_handlers
from .routes import router

__all__ = [
    "APP_TITLE",
    "APP_VERSION",
    "DEFAULT_CONFIG_DIRNAME",
    "DEFAULT_MANIFEST_ROOT",
    "create_app",
    "app",
]

#: OpenAPI 里展示的应用名。
APP_TITLE: Final[str] = "CEP Context Engineering Platform"

#: 应用版本。与 09 计划里 W3 的交付版本对齐，不做自动推导：
#: 契约版本必须由人显式提升，跟着包版本漂移会让客户端无法判断兼容边界。
APP_VERSION: Final[str] = "0.3.0"

#: 仓库内配置目录名，相对仓库根。
DEFAULT_CONFIG_DIRNAME: Final[str] = "config"

#: 配置未声明 manifest_root 时使用的账本目录名，相对仓库根。
DEFAULT_MANIFEST_ROOT: Final[str] = "var/manifests"

#: OpenAPI 描述。三段边界写在最前面，避免读者以为这些能力已经达到生产水准。
APP_DESCRIPTION: Final[str] = (
    "CEP（企业统一上下文工程平台）的 HTTP API。\n\n"
    "【能力供给模式】本平台不预取业务数据塞进上下文，只下发只读工具与口径约束；"
    "Agent 主模型在分析过程中经 POST /v1/tools/invoke 按需取回证据，"
    "每条证据自带 source_uri、版本与有效期，保证结论可溯源。\n\n"
    "【Engine 不自算 token】上下文预算只声明 Spec 规定的上限（budget_declared）；"
    "实际用量只能由 Runtime 或模型网关在真实调用之后经 "
    "POST /v1/manifests/{manifest_id}/runtime-usage 回写，CEP 只记录不计算。\n\n"
    "【鉴权为 MVP 降级方案】身份只通过请求头 X-CEP-Principal（形如 sub:u-chenxf@sf）"
    "与 X-CEP-Scopes（逗号分隔的能力域 scope）传递，请求体不接受任何身份字段。"
    "缺失主体一律返回 401 AUTH_INVALID。该方案不代表已达到生产鉴权水平，"
    "真实凭证体系将在 W5 接入 DSH 时替换。\n\n"
    "【错误码分流】所有错误响应统一为 error.code、error.retryable、"
    "error.allow_continue 与 error.details 四项。SCENE_AMBIGUOUS（409）与 "
    "SCENE_UNRESOLVED（422）属于「该问用户」，SPEC_VERSION_INVALID（500）属于"
    "「该修配置」，客户端应只按 code 分流，不需要解析中文说明。"
)


def _resolve_config_dir(config_dir: Path | None) -> Path:
    """确定本次装配使用的配置目录。

    参数:
        config_dir: 调用方显式给出的配置目录；None 表示按仓库结构推导。

    返回:
        解析后的绝对配置目录。

    说明:
        允许为 None 是为了让 uvicorn 的 --factory 模式可以无参启动
        （cep.api.app:create_app）。推导路径来自本文件位置：本文件位于
        service/cep/api/app.py，向上四级即仓库根，其下的 config 目录就是默认配置目录。
        推导只在调用时发生，import 阶段不读盘。
    """

    if config_dir is not None:
        return Path(config_dir).resolve()

    repo_root = Path(__file__).resolve().parents[3]
    return (repo_root / DEFAULT_CONFIG_DIRNAME).resolve()


def _resolve_manifest_root(
    config: dict[str, Any],
    *,
    config_dir: Path,
    manifest_root: Path | None,
) -> Path:
    """确定账本根目录。

    优先级：显式入参 > 全局配置的 manifest_root > 内置缺省值。
    配置里的 manifest_root 是相对仓库根的路径（例如 var/manifests），而配置文件
    位于仓库的 config 子目录内，因此基准是 config_dir.parent 而不是 config_dir；
    若配置写的是绝对路径，pathlib 的右操作数为绝对路径时直接取它，无需特判。

    参数:
        config: 已装载的全局配置映射。
        config_dir: 配置目录。
        manifest_root: 显式指定的账本根目录；None 表示按配置推导。

    返回:
        解析后的绝对账本根目录。
    """

    if manifest_root is not None:
        return Path(manifest_root).resolve()

    raw = config.get("manifest_root")
    if isinstance(raw, str) and raw.strip():
        return (config_dir.parent / raw.strip()).resolve()
    return (config_dir.parent / DEFAULT_MANIFEST_ROOT).resolve()


def create_app(
    *,
    config_dir: Path | None = None,
    manifest_root: Path | None = None,
) -> FastAPI:
    """按配置目录装配一个可直接服务的 FastAPI 应用。

    装配顺序固定为「全局配置 → 流水线 → Provider 注册表 → 账本读写器 → 异常处理器
    → 路由 → AppState」，前一步失败就不会留下半个可用状态：装配期出错应该在启动时
    暴露，而不是让第一次请求去承担。

    参数:
        config_dir: 配置目录（其下应有 cep.config.yaml）；None 表示按仓库结构推导。
        manifest_root: 账本根目录；None 表示按全局配置的 manifest_root 推导。

    返回:
        装配完成、可直接交给 uvicorn 或 TestClient 的应用实例。

    异常:
        CEPError: 全局配置、Spec、规则、目录或 Provider 夹具任一处装载失败
            （错误码统一为 SPEC_VERSION_INVALID，属于配置故障）。
    """

    resolved_config_dir = _resolve_config_dir(config_dir)

    # 先单独读一次全局配置：账本目录来自它，且读取失败要在这里给出明确归属。
    config_path = resolved_config_dir / CONFIG_FILENAME
    try:
        config: dict[str, Any] = load_config(config_path)
    except LoadError as exc:
        raise CEPError(
            CEPErrorCode.SPEC_VERSION_INVALID,
            f"全局配置装载失败：{exc.message}",
            details={"path": str(config_path), "reason": "config_load_failed"},
        ) from exc

    # ① 上下文定义 + ② 身份与权限 + ③ 上下文获取 + ④ 上下文组装：整条流水线。
    pipeline = ContextPipeline.from_config(resolved_config_dir)

    # ⑤ 上下文获取的后端：Provider 实例注册表。装载失败即启动失败，
    #    不允许「先起来再发现某个来源没有实现」——那会让来源缺失看起来像没有数据。
    provider_registry = ProviderRegistry.from_config(resolved_config_dir)
    provider_registry.load_all()

    # ⑥ 注入与记录：账本读写器。目录只在真正落盘时创建（append_jsonl 会自动建目录），
    #    装配阶段不写盘，避免「只是构造一个应用」就产生副作用。
    resolved_manifest_root = _resolve_manifest_root(
        config,
        config_dir=resolved_config_dir,
        manifest_root=manifest_root,
    )
    manifest_writer = ManifestWriter(resolved_manifest_root)
    manifest_reader = ManifestReader(resolved_manifest_root)

    application = FastAPI(
        title=APP_TITLE,
        version=APP_VERSION,
        description=APP_DESCRIPTION,
    )
    register_exception_handlers(application)
    application.include_router(router)
    setattr(
        application.state,
        STATE_ATTR,
        AppState(
            pipeline=pipeline,
            provider_registry=provider_registry,
            manifest_writer=manifest_writer,
            manifest_reader=manifest_reader,
            config=config,
        ),
    )

    # FastAPI 把每个 Security 依赖渲染成一个独立的 security 需求对象，
    # OpenAPI 对数组元素的语义是「任一满足即可」，于是同时用两个 APIKeyHeader
    # 会得到 [{CepPrincipal: []}, {CepScopes: []}]，被读成「二选一」。实际语义是
    # 「两者都要」。这里把它们合并成单个对象 [{CepPrincipal: [], CepScopes: []}]，
    # 让生成的客户端知道两个头都得配。
    #
    # 不改依赖声明的原因：这是 FastAPI 的渲染规则，不是依赖写错了。用 Security
    # 声明才能让 scheme 出现在契约里（这正是上一个修复的目的），合并只能放在
    # 契约生成这一层做。将来 FastAPI 若支持 AND 语义，删掉这段即可。
    base_openapi = application.openapi

    def openapi_with_merged_security() -> dict[str, Any]:
        if application.openapi_schema is not None:
            return application.openapi_schema
        schema = base_openapi()
        for operations in schema.get("paths", {}).values():
            for operation in operations.values():
                security = operation.get("security")
                if not isinstance(security, list) or len(security) < 2:
                    continue
                # 只在「每个元素都是单键对象」时合并，避免把真正的多方案择一关系压平。
                if not all(isinstance(item, dict) and len(item) == 1 for item in security):
                    continue
                merged: dict[str, Any] = {}
                for item in security:
                    merged.update(item)
                operation["security"] = [merged]
        application.openapi_schema = schema
        return schema

    application.openapi = openapi_with_merged_security  # type: ignore[method-assign]
    return application


#: 模块级应用实例固定为 None：装配会读配置，import 阶段不做任何 IO。
#: 生产启动用 uvicorn 的 --factory 参数调用 create_app，测试则在用例里显式构造，
#: 这样才能把「配置目录」与「账本目录」替换成临时路径而不污染仓库。
app: FastAPI | None = None
