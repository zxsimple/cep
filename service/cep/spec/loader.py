"""CEP 上下文规格（Context Spec）的 YAML 装载层。

本模块只做三件事：读取 YAML、交给 pydantic 校验、把结果连同路径与内容摘要
封装成不可变的 LoadedSpec。任何一处失败都转换为 LoadError，并带上文件路径与
逐条格式化后的校验错误，满足「非法 Spec 启动即报错，且报错必须可定位」的要求。

设计要点（对应 V3.2 架构决策）：
    - 校验责任唯一：字段语义与规则编号由 cep.spec.models 承担，本模块不重复实现，
      只负责把 ValidationError 翻译成面向使用者的中文说明。
    - 内容摘要唯一：content_hash 取自 ContextSpec.content_hash()，同内容必得同摘要，
      供缓存键、变更检测与 Manifest 溯源共用，避免多处各自算哈希导致漂移。
    - Profile 不是 Spec：profile.yaml 描述场景身份与版本索引，结构与本模型不同，
      目录扫描时必须跳过，否则会把 Profile 当成非法 Spec 报错。

约定：注释与错误信息使用中文，标识符使用英文。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final

import yaml
from pydantic import ValidationError

from ..core.types import SpecStatus
from .models import ContextSpec

__all__ = [
    "LoadError",
    "LoadedSpec",
    "SPEC_SUFFIXES",
    "PROFILE_FILENAMES",
    "CONFIG_REQUIRED_FIELDS",
    "CONFIG_ALLOWED_TOP_KEYS",
    "CONFIG_ALLOWED_BUDGET_KEYS",
    "CONFIG_API_VERSION",
    "CONFIG_KIND",
    "version_key",
    "load_spec_file",
    "load_spec_dir",
    "load_config",
]

#: 被识别为 Spec 的文件后缀（大小写不敏感）。
SPEC_SUFFIXES: Final[tuple[str, ...]] = (".yaml", ".yml")

#: 场景 Profile 元数据文件名。Profile 描述「场景有哪些版本」，不是 Spec 正文，
#: 扫描 Spec 目录时必须跳过。
PROFILE_FILENAMES: Final[frozenset[str]] = frozenset({"profile.yaml", "profile.yml"})

#: 全局配置（cep.config.yaml）必须存在的顶层字段。
#: 这些字段是各模块的检索入口与缺省值来源，缺失会让下游静默使用错误默认值，
#: 因此必须在装载阶段就拦下来。
CONFIG_REQUIRED_FIELDS: Final[tuple[str, ...]] = (
    "apiVersion",
    "kind",
    "manifest_root",
    "specs_root",
    "defaults",
)

#: 全局配置的固定取值（与 ContextSpec 的 V7 同源，均为 cep/v3）。
CONFIG_API_VERSION: Final[str] = "cep/v3"

#: 全局配置允许出现的全部顶层字段。多出的字段一律报错而不是静默忽略：
#: 拼写错误的键不会生效，却会让使用者以为配置已经起作用。
CONFIG_ALLOWED_TOP_KEYS: Final[frozenset[str]] = frozenset(
    {
        "apiVersion",
        "kind",
        "manifest_root",
        "specs_root",
        "providers_root",
        "rules_root",
        # 目录加载层（cep.catalog）的三类元数据根目录。它们与 providers_root
        # 同级、同属「配置即代码」的资产入口，因此必须进入白名单，否则新增
        # 目录配置会被未知键校验拦下。三者都不是必填项：
        # 只使用其中一部分目录的部署形态是合法的，缺失时由对应的目录装载器
        # 在首次使用时给出「目录不存在」的可定位报错。
        "tools_root",
        "measures_root",
        "prompts_root",
        "defaults",
    }
)

#: 全局配置 defaults.budget 允许出现的字段。
#: 该集合必须与 ContextSpec 的 Budget 模型保持一致：同一含义的字段若在两处
#: 位置不同，配置合并时会出现「声明了却被忽略」的静默失效。
CONFIG_ALLOWED_BUDGET_KEYS: Final[frozenset[str]] = frozenset(
    {"max_input", "output_reserve", "degrade_order"}
)

#: 全局配置的资源类型。
CONFIG_KIND: Final[str] = "CepConfig"


class LoadError(Exception):
    """Spec 或全局配置装载失败。

    参数:
        message: 面向使用者的中文说明，必须包含文件路径与可操作的修正提示。
        path: 出错的文件路径；非文件来源（例如目录不存在）时为 None。
        errors: 原始 pydantic 错误列表（ValidationError.errors() 的返回值），
            保留原样是为了让上层能用机器可读的 loc 定位到具体字段；
            非校验类错误（如 YAML 语法错误）时为空列表。
        cause: 触发本次失败的底层异常，便于排查调用链。

    暴露属性:
        path / message / errors / cause 均为只读语义，异常一旦创建即不可变内容。
    """

    def __init__(
        self,
        message: str,
        *,
        path: Path | None = None,
        errors: list[dict[str, Any]] | None = None,
        cause: BaseException | None = None,
    ) -> None:
        self.path: Path | None = path
        self.message: str = message
        self.errors: list[dict[str, Any]] = list(errors) if errors else []
        self.cause: BaseException | None = cause
        super().__init__(message)

    def __str__(self) -> str:
        return self.message


@dataclass(frozen=True, slots=True)
class LoadedSpec:
    """一份已完成校验的 Spec，附带装载来源与内容摘要。

    这是装载层的输出契约：字段严格为 spec / path / content_hash / raw 四项。
    不可变（frozen）是有意为之——装载结果会在多个并发读取方之间共享，
    任何原地修改都会绕过版本快照与原子指针，导致同一请求看到两份不同内容。

    属性:
        spec: 已通过 pydantic 校验的 ContextSpec 模型。
        path: 该 Spec 的来源文件绝对路径，用于报错定位与审计追溯。
        content_hash: 规格内容摘要，形如 sha256:加 64 位十六进制，
            直接取自 ContextSpec.content_hash()，与 Manifest 中的 hash 同源。
        raw: safe_load 得到的原始 YAML 映射（校验前），仅用于诊断与差异比对，
            业务逻辑不得读取它来代替模型字段，否则会绕过全部校验规则。
    """

    spec: ContextSpec
    path: Path
    content_hash: str
    raw: dict[str, Any] = field(repr=False)

    @property
    def name(self) -> str:
        """Spec 名称，即 metadata.name（场景名）。"""

        return self.spec.metadata.name

    @property
    def version(self) -> str:
        """Spec 版本号，即 metadata.version（语义化版本）。"""

        return self.spec.metadata.version

    @property
    def status(self) -> SpecStatus:
        """Spec 生命周期状态。"""

        return self.spec.metadata.status

    @property
    def is_published(self) -> bool:
        """是否处于可被 Engine 装载的 published 状态。"""

        return self.spec.is_published()


def version_key(version: str) -> tuple[int, ...]:
    """把语义化版本号转成可比较的整数元组。

    版本号必须按数值逐段比较，禁止直接比较字符串：字符串比较会得出
    1.10.0 小于 1.9.0 的错误结论，导致每次发版都装载到旧版本。

    预发布与构建元数据后缀（如 1.1.0-draft、1.1.0+build7）在此处被剥离，
    只比较主版本号段；同主版本时由调用方按路径等稳定键兜底排序。

    参数:
        version: 形如 1.0.0 / 1.10.0 / 1.1.0-draft 的版本号。

    返回:
        逐段整数元组，例如 1.10.0 转为 (1, 10, 0)。

    异常:
        LoadError: 版本号不是由点分隔的整数段，无法比较。
    """

    # 去掉 -pre 与 +build 后缀，只保留主版本号段。
    core = version.split("-", 1)[0].split("+", 1)[0]
    try:
        return tuple(map(int, core.split(".")))
    except ValueError as exc:
        raise LoadError(
            f"版本号无法按数值比较：{version}。版本号必须形如 1.0.0，"
            "由点分隔的整数段组成；版本号会在 Manifest 与缓存键中作为锁定依据，"
            "格式不一致会导致同一版本的缓存与审计记录无法对齐",
            cause=exc,
        ) from exc


def _format_validation_error_lines(exc: ValidationError) -> list[str]:
    """把 pydantic 校验错误逐条格式化为中文可读的行。

    每条同时保留字段定位（loc）与说明（msg）：只有 msg 无法定位到具体字段，
    只有 loc 看不出为什么错，两者合起来使用者才能直接动手修改。

    参数:
        exc: pydantic 抛出的 ValidationError。

    返回:
        每条形如「  - 字段路径：错误说明」的字符串列表。
    """

    lines: list[str] = []
    for error in exc.errors():
        location = ".".join(str(part) for part in error.get("loc", ()))
        # 顶层校验错误（例如 ContextSpec 自身的 model_validator）没有 loc，
        # 用 <root> 标注，避免出现空字段名。
        location = location or "<root>"
        lines.append(f"  - {location}：{error.get('msg', '')}")
    return lines


def _read_yaml_mapping(path: Path, *, label: str = "Spec 文件") -> dict[str, Any]:
    """读取 YAML 文件并确认顶层是映射。

    参数:
        path: 待读取的文件路径。
        label: 错误信息中的文件类别描述，用于区分 Spec 与全局配置。

    返回:
        safe_load 得到的顶层映射。

    异常:
        LoadError: 文件不存在、不可读、YAML 语法错误或顶层不是映射。
    """

    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError as exc:
        raise LoadError(f"{label}不存在：{path}", path=path, cause=exc) from exc
    except OSError as exc:
        raise LoadError(
            f"{label}无法读取：{path}（{exc.strerror or exc}）",
            path=path,
            cause=exc,
        ) from exc

    try:
        data = yaml.safe_load(text)
    except yaml.YAMLError as exc:
        # YAML 语法错误没有 field loc，直接把解析器给出的位置信息带出去，
        # 否则使用者只知道「错了」却不知道错在哪一行。
        raise LoadError(
            f"{label}不是合法的 YAML：{path}\n  解析器信息：{exc}",
            path=path,
            cause=exc,
        ) from exc

    if not isinstance(data, dict):
        raise LoadError(
            f"{label}顶层必须是映射（形如 key: value）：{path}，"
            f"实际解析结果为 {type(data).__name__}。"
            "空文件或只含列表的 YAML 无法表达 apiVersion / metadata / spec 三段结构",
            path=path,
        )

    return data


def load_spec_file(path: Path) -> LoadedSpec:
    """装载并校验单个 Spec 文件。

    流程固定为：读取 YAML 映射、ContextSpec.model_validate 全量校验、
    计算内容摘要、封装为不可变 LoadedSpec。校验失败时抛出的 LoadError
    会同时带上文件路径与逐条（含 loc 与 msg）的错误说明。

    参数:
        path: Spec 文件路径。

    返回:
        已完成校验的 LoadedSpec。

    异常:
        LoadError: 文件不可读、YAML 非法、顶层不是映射或校验未通过。
    """

    path = Path(path)
    raw = _read_yaml_mapping(path)

    try:
        spec = ContextSpec.model_validate(raw)
    except ValidationError as exc:
        lines = _format_validation_error_lines(exc)
        message = (
            f"Spec 文件校验失败：{path}（共 {len(lines)} 处错误）\n"
            + "\n".join(lines)
            + "\n以上规则对应 V3.2 架构决策；非法 Spec 不允许进入 Engine，"
            "请按提示修正后重新装载。"
        )
        raise LoadError(
            message,
            path=path,
            errors=exc.errors(),
            cause=exc,
        ) from exc

    return LoadedSpec(
        spec=spec,
        path=path,
        content_hash=spec.content_hash(),
        raw=raw,
    )


def load_spec_dir(dir_path: Path) -> list[LoadedSpec]:
    """递归装载目录下的全部 Spec 文件，并按版本号升序返回。

    扫描规则：
        - 递归匹配 .yaml 与 .yml（场景名分目录、目录内按版本存放，因此必须递归）；
        - 跳过 profile.yaml / profile.yml（Profile 是场景元数据，不是 Spec 正文）；
        - 任一文件校验失败立即抛出 LoadError，不做「跳过坏文件继续装载」的容错，
          否则非法 Spec 会被静默忽略，Engine 可能装载到与预期不同的版本。

    排序规则：先按数值化的语义化版本号（version_key）升序，同版本时按文件路径
    兜底，保证同一份目录在任意机器上得到确定顺序。

    参数:
        dir_path: Spec 根目录（也可以是单个场景目录）。

    返回:
        按版本升序排列的 LoadedSpec 列表。

    异常:
        LoadError: 目录不存在，或其中任一 Spec 文件装载失败。
    """

    dir_path = Path(dir_path)
    if not dir_path.is_dir():
        raise LoadError(
            f"Spec 目录不存在或不是目录：{dir_path}。"
            "请检查全局配置中的 specs_root 是否指向正确的配置目录",
            path=dir_path,
        )

    # 先按路径排序再装载：这样即使存在多个非法文件，报错顺序也是稳定的，
    # 便于在 CI 中复现与逐条修复。
    candidates = sorted(
        (
            candidate
            for candidate in dir_path.rglob("*")
            if candidate.is_file()
            and candidate.suffix.lower() in SPEC_SUFFIXES
            and candidate.name not in PROFILE_FILENAMES
        ),
        key=lambda candidate: str(candidate),
    )

    loaded = [load_spec_file(candidate) for candidate in candidates]

    # 版本号必须按数值比较（1.10.0 大于 1.9.0），同版本时用路径兜底保证确定顺序。
    loaded.sort(key=lambda item: (version_key(item.version), str(item.path)))
    return loaded


def load_config(path: Path) -> dict[str, Any]:
    """装载全局配置 cep.config.yaml，并做基本字段存在性检查。

    本函数只保证「全局配置的结构可用」：顶层必须是映射，且各模块依赖的检索入口
    与缺省值字段必须存在。具体 Spec 的字段语义与预算关系不在此校验——那由
    ContextSpec 的 V1 至 V8 规则负责，两处校验职责不重叠。

    参数:
        path: 全局配置文件路径。

    返回:
        safe_load 得到的配置映射（保持 YAML 原始结构，不做类型转换）。

    异常:
        LoadError: 文件不可读、YAML 非法、顶层不是映射、缺少必填字段或字段类型错误。
    """

    path = Path(path)
    raw = _read_yaml_mapping(path, label="全局配置")

    missing = [name for name in CONFIG_REQUIRED_FIELDS if name not in raw]
    if missing:
        raise LoadError(
            f"全局配置缺少必填字段：{path}（缺少 {'、'.join(missing)}）。"
            "这些字段是各模块的检索入口与缺省值来源，缺失会让下游静默使用错误默认值，"
            "请在 cep.config.yaml 中补齐后再启动",
            path=path,
        )

    if raw["apiVersion"] != CONFIG_API_VERSION:
        raise LoadError(
            f"全局配置 apiVersion 必须为 {CONFIG_API_VERSION}：{path}，"
            f"当前值：{raw['apiVersion']!r}。平台内全部配置以 cep/v3 为契约基准，"
            "旧版本字段语义不同，混用会导致预算与目录约定不可预期",
            path=path,
        )

    if raw["kind"] != CONFIG_KIND:
        raise LoadError(
            f"全局配置 kind 必须为 {CONFIG_KIND}：{path}，当前值：{raw['kind']!r}。"
            "装载器只认这一种全局配置资源类型",
            path=path,
        )

    # 目录类字段必须是非空字符串：用到时才发现的类型错误会让故障点远离配置本身。
    for name in ("manifest_root", "specs_root"):
        value = raw[name]
        if not isinstance(value, str) or not value.strip():
            raise LoadError(
                f"全局配置 {name} 必须是非空字符串路径：{path}，"
                f"当前值：{value!r}。留空会导致留痕或 Spec 检索落到意料之外的目录",
                path=path,
            )

    # 缺省预算必须存在且是映射：Spec 未显式声明预算时直接继承这里，
    # 缺少 budget 会让「未声明预算」的场景在组装阶段才报错。
    defaults = raw["defaults"]
    if not isinstance(defaults, dict):
        raise LoadError(
            f"全局配置 defaults 必须是映射：{path}，当前值：{type(defaults).__name__}。"
            "缺省值需要按 budget 等子项分组声明",
            path=path,
        )

    budget = defaults.get("budget")
    if not isinstance(budget, dict):
        raise LoadError(
            f"全局配置 defaults.budget 必须是映射：{path}，"
            f"当前值：{type(budget).__name__}。缺省预算至少需要声明 "
            "max_input 与 output_reserve 两项",
            path=path,
        )

    for name in ("max_input", "output_reserve"):
        if name not in budget:
            raise LoadError(
                f"全局配置 defaults.budget 缺少字段 {name}：{path}。"
                "缺省预算必须同时声明输入预算总量与输出预留额度，"
                "只给其中一项会导致预算关系无法校验（V3.2 预算分为输入预算与输出预留两部分）",
                path=path,
            )

    # 未知键必须报错而不是静默忽略：拼写错误的键（如 degrade_ordre）会让
    # 用户以为配置已生效，实际降级顺序退回内置默认，行为与配置不符且难以定位。
    unknown_top = sorted(set(raw) - CONFIG_ALLOWED_TOP_KEYS)
    if unknown_top:
        raise LoadError(
            f"全局配置存在未知字段：{path}（{'、'.join(unknown_top)}）。"
            f"允许的顶层字段为 {'、'.join(sorted(CONFIG_ALLOWED_TOP_KEYS))}；"
            "拼写错误的字段不会生效，请在 cep.config.yaml 中改正或删除",
            path=path,
        )

    unknown_budget = sorted(set(budget) - CONFIG_ALLOWED_BUDGET_KEYS)
    if unknown_budget:
        raise LoadError(
            f"全局配置 defaults.budget 存在未知字段：{path}（{'、'.join(unknown_budget)}）。"
            f"允许的字段为 {'、'.join(sorted(CONFIG_ALLOWED_BUDGET_KEYS))}；"
            "该结构必须与 Spec 的 spec.context.budget 保持一致，否则同一含义的字段"
            "在两处位置不同，配置合并时会出现声明了却被忽略的静默失效",
            path=path,
        )

    # 降级顺序与 Spec 同构地放在 budget 内，逐项校验为字符串，避免数字或 null
    # 混入后在降级阶段才炸。
    degrade_order = budget.get("degrade_order")
    if degrade_order is not None:
        if not isinstance(degrade_order, list) or not all(
            isinstance(item, str) and item.strip() for item in degrade_order
        ):
            raise LoadError(
                f"全局配置 defaults.budget.degrade_order 必须是非空字符串组成的列表："
                f"{path}，当前值：{degrade_order!r}。"
                "降级顺序会被 Engine 逐项消费，类型不符会让降级在中途失败",
                path=path,
            )

    return raw
