"""CEP 平台命令行入口：配置校验、Spec 解析结果查看、Profile 编译与基线评测执行。

本模块是「配置即代码」的工程化闸门，只提供四个子命令，刻意不做 HTTP 服务或
常驻进程，目的是让 CI 与本地开发用同一条命令判定配置是否可发布、基线是否还守得住：

    validate --config-dir PATH [--verbose]
        一次性校验配置目录下的全部资产：全局配置、Spec 正文、场景规则的 YAML
        语法、三个目录（工具、度量、提示词）与 Provider 夹具的结构，以及它们
        之间的交叉引用。任何一个文件非法即退出码 1，全通过退出码 0。

    explain --spec PATH
        打印单个 Spec 的解析结果 JSON，用于评审与排查「这份配置最终被理解成什么」。

    compile --scene NAME --out DIR [--config-dir PATH]
        把场景配置编译成 Profile 产物并写成 DIR/场景名.json，
        同时打印 spec_hash 与 ttl_seconds。运行时自持执行所需的全部说明
        （稳定段正文、工具口径常量、预算、Fail Closed 动作）都在产物里。

    eval --config-dir PATH [--suite PATH] [--run-id STR] [--on-date DATE]
         [--json] [--no-record]
        装载基线评测集，逐条按用例类型构造执行条件并真的走一遍流水线，
        打印中文报告或 JSON，并把本次 EvalRun 追加进 eval-runs 账本。
        门禁不通过（存在失败或错误用例）时退出码为 1。

设计要点：
    - 逐文件校验而不是一次性装载：load_spec_dir 遇到第一个非法文件就抛错，
      而校验命令的价值恰恰是「一次跑完，把所有坏文件都列出来」，因此这里对每个
      文件单独调用 load_spec_file，把失败逐个收进报告；只有全部单文件检查通过后，
      才追加一次 SpecRegistry 装载，用于发现跨文件的重复 name 加 version 冲突。
    - 报告必须可定位：每个文件一行，前缀为 [ok] 或 [fail]，失败行附带压成
      单行的错误说明，避免多行报错把「每文件一行」的契约打散。
    - 语法合法不等于结构合法：工具、度量、提示词三个目录的字段语义由
      cep.catalog 下的模型约束，只做 safe_load 会把坏字段一直放到装配阶段
      才暴露，因此这三处额外走一次真实装载（见 _check_catalogs）；Provider
      夹具（config/fixtures）同理，由 cep.provider 的注册表真实装载
      （见 _check_fixtures），保证 validate 全绿就等于装配期不会因夹具失败。
    - eval 的退出码直接取自门禁结论：门禁不通过必须让 CI 拦下来，
      而不是打一份看起来没问题的报告就返回 0。
    - 出口码唯一：把 argparse 的返回与业务失败统一收敛到 main 的 int 返回值，
      由模块末尾的 SystemExit 抛出，便于被测试直接调用 main 断言。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import date
from pathlib import Path
from typing import Any, Final, Sequence

import yaml

from .catalog import (
    CatalogError,
    MeasureCatalog,
    PromptCatalog,
    ToolCatalog,
)
from .core.errors import CEPError
from .core.ids import new_ulid
from .eval import (
    EvalRunner,
    append_run,
    check_run_id,
    eval_runs_root,
    load_suite,
    render_json,
    render_text,
)
from .manifest import ManifestReader, ManifestWriter
from .pipeline import ContextPipeline
from .profile import compile_profile
from .provider import (
    FIXTURES_DIRNAME,
    PROVIDER_CLASSES,
    ProviderError,
    ProviderRegistry,
)
from .spec import (
    PROFILE_FILENAMES,
    SPEC_SUFFIXES,
    LoadError,
    LoadedSpec,
    SpecRegistry,
    load_config,
    load_spec_file,
)

__all__ = ["main", "build_parser"]

#: 全局配置文件名。固定放在配置目录根部，与 specs 目录同级。
CONFIG_FILENAME: Final[str] = "cep.config.yaml"

#: Spec 目录名。Spec 按场景名分目录、目录内按版本号存放，因此需要递归扫描。
SPECS_DIRNAME: Final[str] = "specs"

#: 评测集目录名与缺省评测集文件名，eval 子命令未显式给 --suite 时按此查找。
EVAL_DIRNAME: Final[str] = "eval"
DEFAULT_SUITE_FILENAME: Final[str] = "timeliness-regression.yaml"

#: 账本根目录的缺省值，仅在全局配置未声明 manifest_root 时使用。
DEFAULT_MANIFEST_ROOT: Final[str] = "var/manifests"

#: eval 子命令 --config-dir 的缺省值。相对路径以调用时的当前目录为基准解释，
#: 与 make 在 service 目录下执行的约定一致。
DEFAULT_EVAL_CONFIG_DIR: Final[str] = "../config"

#: 额外做 YAML 语法校验的资产目录（相对配置目录）。
#: 工具、度量、提示词三个目录是 W2 新增的资产：它们同样必须逐个文件确认
#: 「能被 safe_load 解析」，否则语法错误会一直潜伏到装配阶段才暴露。
#: fixtures 是 W3 新增的资产：它和前面三个目录一样属于「配置文件」，进校验的
#: 方式一致——先在这里确认单文件语法，再由 _check_fixtures 做结构校验。
AUX_ASSET_DIRS: Final[tuple[str, ...]] = (
    "rules",
    "providers",
    "eval",
    "tools",
    "measures",
    "prompts",
    "fixtures",
)

#: 需要做真实结构校验的目录及其装载器（目录名、装载器类型、中文名称）。
#: 结构校验必须走各自模块的装载器而不是 safe_load：只有装载器会执行 pydantic
#: 模型校验，才能把「工具通道写了 http」「字段拼错」这类问题拦在配置阶段，
#: 而不是等到 pipeline 装配时才报错。
CATALOG_LOADERS: Final[
    tuple[
        tuple[str, type[ToolCatalog] | type[MeasureCatalog] | type[PromptCatalog], str],
        ...,
    ]
] = (
    ("tools", ToolCatalog, "工具目录"),
    ("measures", MeasureCatalog, "度量目录"),
    ("prompts", PromptCatalog, "提示词目录"),
)

#: 允许在 rendering.tools 中声明、但不要求工具目录有对应工具的用途。
#: relevant_memory 的记忆召回由 Provider 在组装阶段内部完成，刻意不向 Agent
#: 下发工具，因此即使工具目录没有该用途的工具也是合法配置，必须豁免；
#: 其余用途被 rendering.tools 声明却查不到工具属于配置缺陷。
TOOLLESS_PURPOSES: Final[frozenset[str]] = frozenset({"relevant_memory"})


#: [ok] 与 [fail] 前缀。两者宽度不同，用空格补齐让路径列对齐。
_PREFIX_OK: Final[str] = "  [ok]   "
_PREFIX_FAIL: Final[str] = "  [fail] "


def _single_line(text: object) -> str:
    """把可能是多行的错误说明压成单行。

    校验报告约定「每个文件一行」，而 LoadError 会带换行分隔的逐条字段错误，
    直接打印会破坏报告结构。这里把所有连续空白折叠成单个空格，保留信息量。

    参数:
        text: 任意对象，通常是异常或字符串。

    返回:
        折叠空白后的单行文本。
    """

    return " ".join(str(text).split())


def _display_path(path: Path, base: Path) -> str:
    """把路径转成相对配置目录的展示形式。

    报告里的路径要能直接对应当前目录结构，因此优先用相对路径；
    当目标不在配置目录下（例如 --config-dir 指错了地方）时退回绝对路径，
    避免出现一串无意义的上级目录回退符。

    参数:
        path: 待展示的路径。
        base: 展示基准目录，通常是 --config-dir 的解析结果。

    返回:
        相对路径（POSIX 分隔符）或绝对路径字符串。
    """

    try:
        return Path(path).resolve().relative_to(Path(base).resolve()).as_posix()
    except ValueError:
        return str(Path(path).resolve())


def _iter_yaml_files(root: Path) -> list[Path]:
    """列出目录下全部 YAML 文件，按路径排序。

    排序是为了让报告顺序在任何机器上都一致，便于 diff 与 CI 复现。

    参数:
        root: 待扫描的目录。

    返回:
        按路径升序排列的 YAML 文件列表；目录不存在时返回空列表。
    """

    root = Path(root)
    if not root.is_dir():
        return []
    return sorted(
        (
            candidate
            for candidate in root.rglob("*")
            if candidate.is_file() and candidate.suffix.lower() in SPEC_SUFFIXES
        ),
        key=lambda candidate: str(candidate),
    )


def _iter_spec_files(specs_root: Path) -> list[Path]:
    """列出 Spec 根目录下全部待校验的 Spec 文件。

    扫描规则与 cep.spec.loader.load_spec_dir 保持一致：递归匹配 YAML 后缀，
    跳过 profile.yaml 等场景元数据文件（它们不是 Spec 正文，结构也不同）。

    参数:
        specs_root: Spec 根目录，例如 config/specs。

    返回:
        按路径升序排列的 Spec 文件列表；目录不存在时返回空列表。
    """

    return [
        candidate
        for candidate in _iter_yaml_files(specs_root)
        if candidate.name not in PROFILE_FILENAMES
    ]


class _Report:
    """校验报告收集器：统一打印前缀、累计计数。

    把打印与计数放在一处，是为了保证「每文件一行」与「结尾汇总的分子分母」
    永远由同一组数据推导，不会出现打印了却漏计、或计了却没打印的情况。
    """

    def __init__(self) -> None:
        self.passed: int = 0
        self.failed: int = 0

    def ok(self, path: Path, base: Path, detail: str | None = None) -> None:
        """记录一个通过的文件。

        参数:
            path: 通过的文件路径。
            base: 相对路径基准目录。
            detail: 可选附加说明，仅 --verbose 时传入，紧随其后缩进打印。
        """

        self.passed += 1
        print(f"{_PREFIX_OK}{_display_path(path, base)}")
        if detail:
            # 缩进长度与前缀等宽，让附加信息与路径列左对齐。
            print(f"{' ' * len(_PREFIX_OK)}{detail}")

    def fail(self, path: Path, base: Path, message: object) -> None:
        """记录一个失败的文件。

        参数:
            path: 失败的文件路径。
            base: 相对路径基准目录。
            message: 失败原因，会被压成单行。
        """

        self.failed += 1
        print(f"{_PREFIX_FAIL}{_display_path(path, base)}: {_single_line(message)}")

    @property
    def total(self) -> int:
        """已检查的文件总数。"""

        return self.passed + self.failed

    def summary(self) -> str:
        """结尾汇总行，形如「校验完成: 3 通过, 0 失败」。"""

        return f"校验完成: {self.passed} 通过, {self.failed} 失败"


def _check_config(config_path: Path, base: Path, report: _Report) -> bool:
    """校验全局配置文件，并把结果记入报告。

    参数:
        config_path: cep.config.yaml 的路径。
        base: 相对路径基准目录。
        report: 报告收集器。

    返回:
        是否通过。
    """

    try:
        load_config(config_path)
    except LoadError as exc:
        report.fail(config_path, base, exc.message)
        return False
    report.ok(config_path, base)
    return True


def _check_spec_files(
    specs_root: Path,
    base: Path,
    report: _Report,
    *,
    verbose: bool,
) -> list[LoadedSpec]:
    """逐文件校验 Spec，返回全部通过校验的装载结果。

    单个文件失败不会中断后续文件：校验命令的目标是一次性列出所有问题。
    只有在没有任何单文件失败时，调用方才应追加注册表级检查。

    参数:
        specs_root: Spec 根目录。
        base: 相对路径基准目录。
        report: 报告收集器。
        verbose: 是否输出 name@version、内容摘要与来源数量。

    返回:
        通过校验的 LoadedSpec 列表；失败的文件不出现在结果中。
    """

    candidates = _iter_spec_files(specs_root)
    if not candidates:
        # 目录缺失或为空都视为失败：没有 Spec 意味着平台无法组装任何上下文。
        report.fail(
            specs_root,
            base,
            "未找到任何 Spec 文件：请确认配置目录下的 specs 子目录存在，"
            "且每个场景目录内有按版本号命名的 YAML 文件",
        )
        return []

    loaded: list[LoadedSpec] = []
    for candidate in candidates:
        try:
            item = load_spec_file(candidate)
        except LoadError as exc:
            report.fail(candidate, base, exc.message)
            continue

        detail: str | None = None
        if verbose:
            detail = (
                f"{item.name}@{item.version} "
                f"content_hash={item.content_hash} "
                f"sources={len(item.spec.spec.context.sources)}"
            )
        report.ok(candidate, base, detail)
        loaded.append(item)
    return loaded


def _check_registry(specs_root: Path, base: Path, report: _Report) -> None:
    """追加一次注册表装载，发现跨文件的重复 name 加 version 冲突。

    单文件校验无法发现「同一场景同一版本存在两份文件」这类问题——两份各自合法，
    合起来才矛盾。注册表装载负责这一层，且在索引构建阶段就会报错。

    参数:
        specs_root: Spec 根目录。
        base: 相对路径基准目录。
        report: 报告收集器。
    """

    registry = SpecRegistry(specs_root)
    try:
        registry.load_all()
    except LoadError as exc:
        report.fail(specs_root, base, f"注册表装载失败：{exc.message}")


def _check_aux_assets(config_dir: Path, base: Path, report: _Report) -> None:
    """校验规则、Provider、评测集与三个目录的 YAML 语法。

    这一层只做 safe_load：只保证「不是坏 YAML」，不保证字段语义正确。
    字段语义由 _check_catalogs 负责，两层分开是为了让报告行同时回答两个问题：
    这个文件能不能解析，以及这套结构能不能装载。

    参数:
        config_dir: 配置目录。
        base: 相对路径基准目录。
        report: 报告收集器。
    """

    for dirname in AUX_ASSET_DIRS:
        for candidate in _iter_yaml_files(config_dir / dirname):
            try:
                # 只解析、不校验结构；safe_load 返回任何类型都算语法合法。
                yaml.safe_load(candidate.read_text(encoding="utf-8"))
            except yaml.YAMLError as exc:
                report.fail(candidate, base, f"不是合法的 YAML：{exc}")
            except OSError as exc:
                report.fail(candidate, base, f"无法读取：{exc.strerror or exc}")
            else:
                report.ok(candidate, base)


def _check_catalogs(config_dir: Path, base: Path, report: _Report) -> None:
    """对工具、度量、提示词三个目录做真实结构校验。

    不做这一层的后果：往 tools/catalog.yaml 里注入 kind 为 http 的非法工具，
    YAML 语法完全合法，报告全部 [ok]，直到 pipeline 装配才抛错。这违反
    「配置不可确认时拒绝」——坏配置必须在 validate 阶段就被拦住。

    只记失败、不记通过：这三个目录的「每文件一行」已由 _check_aux_assets
    给出，这里再打一遍 [ok] 会让同一文件在报告里出现两行。

    参数:
        config_dir: 配置目录。
        base: 相对路径基准目录。
        report: 报告收集器。
    """

    for dirname, loader_cls, label in CATALOG_LOADERS:
        root = config_dir / dirname
        if not root.is_dir():
            # 三个目录都是可选资产：全局配置里对应的根目录字段为空时平台不装载
            # 它们，与 tools_root 等白名单口径一致，因此目录缺失不算失败。
            continue

        catalog = loader_cls(root)
        try:
            catalog.load_all()
        except CatalogError as exc:
            # 装载器已经给出带文件路径的中文说明，这里只补上目录类别，
            # 让使用者不必读完整段文字就能判断是哪个目录出了问题。
            report.fail(
                exc.path or root,
                base,
                f"{label}结构校验失败：{exc.message}",
            )


def _check_fixtures(config_dir: Path, base: Path, report: _Report) -> None:
    """对 Provider 夹具做真实结构校验。

    只做 safe_load 是不够的：它能发现「少了一个冒号」，却发现不了「字段名拼错」
    或「version 写成整数」这类结构问题——后者 YAML 语法完全合法，却会让条目在
    装载时被拒，表现为某个来源永远取不到数。夹具的结构语义（文档头、条目字段
    白名单、provider_id 是否已实现）全部由 cep.provider 的装载器承担，因此这里
    直接复用 ProviderRegistry.load_all，与 API 启动装配走同一条校验路径：
    validate 全绿即意味着装配期不会因为夹具结构失败。

    只记失败、不记通过：夹具的「每文件一行」已由 _check_aux_assets 给出，
    这里再打一遍 [ok] 会让同一文件在报告里出现两行。

    参数:
        config_dir: 配置目录。
        base: 相对路径基准目录。
        report: 报告收集器。
    """

    root = config_dir / FIXTURES_DIRNAME
    if not root.is_dir():
        # 夹具与 tools_root 一样是可选资产：没有夹具意味着平台不接任何
        # Provider 数据源，此时不存在「夹具写错」的问题，目录缺失不算失败。
        return

    registry = ProviderRegistry.from_config(config_dir)
    try:
        registry.load_all()
    except ProviderError as exc:
        # 失败行尽量落到具体夹具：ProviderError 带 provider_id（注册表级故障用
        # PROVIDER_REGISTRY_ID 占位），按它反查夹具文件即可定位，不必去解析
        # 错误文本里的路径。查不到时退回夹具目录，至少说明是哪一层出的问题。
        fixture_paths = _fixture_provider_paths(config_dir) or {}
        report.fail(
            fixture_paths.get(exc.provider_id, root),
            base,
            f"夹具结构校验失败：{exc.message}",
        )
    except Exception as exc:
        # 兜底：装载器的任何非预期异常也必须收敛成一条失败，而不是让 validate
        # 带着异常栈崩掉——校验命令的契约是「输出报告并给退出码」。
        report.fail(root, base, f"夹具结构校验异常：{type(exc).__name__}: {exc}")


def _fixture_provider_paths(config_dir: Path) -> dict[str, Path] | None:
    """收集夹具目录下 provider_id 到夹具文件的映射。

    配对检查需要「夹具里到底声明了哪些 provider_id」，而这一步只需读顶层
    字段；字段语义已由 _check_fixtures 走注册表校验过，这里不重复校验。

    参数:
        config_dir: 配置目录。

    返回:
        provider_id 到夹具文件的映射；夹具目录不存在时返回 None，
        表示该资产未配置，配对检查无从谈起。
    """

    root = config_dir / FIXTURES_DIRNAME
    if not root.is_dir():
        return None

    mapping: dict[str, Path] = {}
    for candidate in _iter_yaml_files(root):
        try:
            payload = yaml.safe_load(candidate.read_text(encoding="utf-8"))
        except (yaml.YAMLError, OSError):
            # 语法错误已由 _check_aux_assets 报告，这里跳过避免重复计失败。
            continue
        if isinstance(payload, dict) and isinstance(payload.get("provider_id"), str):
            mapping.setdefault(payload["provider_id"].strip(), candidate)
    return mapping


def _load_tool_catalog(config_dir: Path) -> ToolCatalog | None:
    """装载工具目录，供交叉引用检查使用。

    这里再装载一次而不是从 _check_catalogs 传回来，是为了让两个函数的签名
    各自只依赖配置目录：装载本身是毫秒级的小文件读取，而交叉引用只有在
    前面全部通过时才会执行，此时装载必然成功，不会出现两处报同一份错误。

    参数:
        config_dir: 配置目录。

    返回:
        已装载的 ToolCatalog；工具目录不存在或装载失败时返回 None。
    """

    root = config_dir / "tools"
    if not root.is_dir():
        # 工具目录属于可选资产：未配置时平台不下发任何工具，跳过相关检查。
        return None

    catalog = ToolCatalog(root)
    try:
        catalog.load_all()
    except CatalogError:
        # 装载失败已由 _check_catalogs 记过失败，这里不再重复计一次。
        return None
    return catalog


def _check_cross_references(
    config_dir: Path,
    base: Path,
    report: _Report,
    loaded: list[LoadedSpec],
) -> None:
    """校验配置之间的交叉引用是否闭环。

    单文件合法不等于整套配置自洽：Spec 里声明的 Provider 可能没有注册，
    规则里指向的 Profile 可能根本不存在，rendering.tools 里声明的用途可能
    在工具目录里没有任何工具承担。这些问题都能通过逐文件校验，
    却会在运行时的取数、场景解析或能力供给阶段才暴露，
    且表现为「静默降级」而不是报错。

    校验五类问题:
        1. Spec 的每个 source.provider 必须在 config/providers 下有同 provider_id 的文件；
        2. 有夹具实现的 provider_id 在 config/providers 注册后，必须在 config/fixtures
           下有同 provider_id 的夹具；反之夹具的 provider_id 也必须在注册表里存在。
           这一类专门拦「注册表说有能力、实际没有数据源」的静默失效；
        3. rules 里 status 为 active 的 profile，必须在 config/specs 下有对应目录。
           status 为 planned 的规则只登记复用方向，不参与命中，因此豁免；
        4. Spec 的 rendering.tools 每一项必须是工具目录里确有工具承担的用途
           （relevant_memory 例外，见 TOOLLESS_PURPOSES）；
        5. sources[].purpose 若有对应工具，该工具的 authz.scope 必须是非空字符串。

    工具相关两项只在 config/tools 存在时执行：工具目录属于可选资产，
    平台未配置工具目录时不下发任何工具，此时 rendering.tools 的用途查不到
    工具是必然结果而非配置缺陷，报错只会制造噪声。夹具配对同理，
    夹具目录不存在时不检查。

    参数:
        config_dir: 配置目录。
        base: 相对路径基准目录。
        report: 报告收集器。
        loaded: 已通过单文件校验的 Spec 列表。
    """

    # 1. Provider 注册表：收集已注册的 provider_id。
    registered: set[str] = set()
    providers_root = config_dir / "providers"
    for candidate in _iter_yaml_files(providers_root):
        try:
            payload = yaml.safe_load(candidate.read_text(encoding="utf-8"))
        except (yaml.YAMLError, OSError):
            # 语法错误已由 _check_aux_assets 报告，这里跳过避免重复计失败。
            continue
        if isinstance(payload, dict) and isinstance(payload.get("provider_id"), str):
            registered.add(payload["provider_id"])

    # 2. Profile 目录：收集已存在的场景名。
    known_profiles: set[str] = set()
    specs_root = config_dir / SPECS_DIRNAME
    if specs_root.is_dir():
        known_profiles = {
            child.name for child in specs_root.iterdir() if child.is_dir()
        }

    # 3. 逐个 Spec 校验 Provider 引用。
    for item in loaded:
        for source in item.spec.spec.context.sources:
            if source.provider in registered:
                continue
            report.fail(
                item.path,
                base,
                f"source 声明的 provider 未注册：{source.provider}。"
                f"config/providers 下没有 provider_id 为 {source.provider} 的文件，"
                "取数阶段会静默跳过该来源，导致上下文缺段却不报错。"
                f"已注册：{'、'.join(sorted(registered)) or '（无）'}",
            )

    # 3.5 场景级口径闭环（V9-1 / V9-2）。
    #     为什么必须在配置校验阶段做：Spec 的 context.measures 是口径的来源，
    #     写错 measure 名或指向 superseded 版本时，逐文件校验完全合法，
    #     要等到第一次路由（甚至第一次取数）才暴露。而那时已经拿到上下文，
    #     错误会以「取回空片段」的形式出现，被上层误读成「该指标没有数据」。
    #     这里提前到配置阶段，配置错就报配置错，不要伪装成数据缺失。
    measures_root = config_dir / "measures"
    catalog_measures: set[str] = set()
    if measures_root.is_dir():
        for candidate in _iter_yaml_files(measures_root):
            try:
                payload = yaml.safe_load(candidate.read_text(encoding="utf-8"))
            except (yaml.YAMLError, OSError):
                continue
            if not isinstance(payload, dict):
                continue
            # 目录文件的顶层是 measures 列表，每项一个指标；不要按单指标声明去读顶层，
            # 那样只会得到空集合，反而让 V9-1 报出「目录里什么都没有」的误导信息。
            entries = payload.get("measures")
            if not isinstance(entries, list):
                continue
            for entry in entries:
                if not isinstance(entry, dict):
                    continue
                name = entry.get("name")
                if isinstance(name, str) and name != "":
                    catalog_measures.add(name)

    for item in loaded:
        for declared in item.spec.spec.context.measures:
            if declared.measure not in catalog_measures:
                report.fail(
                    item.path,
                    base,
                    f"context.measures 声明的指标不在度量目录里：{declared.measure}。"
                    "config/measures 下没有该 measure，路由阶段会因找不到口径而"
                    "要么 Fail Closed、要么下发一条没有版本的空约束——"
                    "两种结果都远离配置意图。"
                    f"度量目录已有：{'、'.join(sorted(catalog_measures)) or '（无）'}",
                )
                continue

            # definition_version 省略时按 on_date 取当前 active 版本，属合法用法；
            # 给了就必须是 active 版本，指向 superseded 等于拿历史口径当当前口径。
            if declared.definition_version is None:
                continue
            try:
                catalog = MeasureCatalog(measures_root)
                catalog.load_all()
                snapshot = catalog.get(declared.measure)
                resolved = (
                    None
                    if snapshot is None
                    else snapshot.version_on(date.today())
                )
                if resolved is None:
                    report.fail(
                        item.path,
                        base,
                        f"context.measures 声明的指标当前没有生效版本：{declared.measure}。"
                        "场景级口径必须锁定一个当前生效的版本，否则本轮无法确定"
                        "该用哪一版定义。请检查该指标的生效窗口。",
                    )
                elif resolved.version != declared.definition_version:
                    report.fail(
                        item.path,
                        base,
                        f"context.measures 声明的口径版本不是当前生效版本："
                        f"{declared.measure} 声明 {declared.definition_version}，"
                        f"当前生效 {resolved.version}。"
                        "场景级口径必须锁定当前生效版本，历史版本请用 on_date 回放。",
                    )
            except CEPError as error:
                report.fail(
                    item.path,
                    base,
                    f"context.measures 的口径校验失败：{declared.measure}（{error.message}）",
                )

    # 4. Provider 与夹具配对：注册表声明「有能力」，夹具才证明「有数据源」。
    #    这一步补的是最隐蔽的一类静默失效：Provider 已注册、健康检查也配好了，
    #    但 config/fixtures 下没有对应夹具，取数时返回空结果，上层会把
    #    「没有配置数据源」误读成「该来源确实没有数据」。
    fixture_paths = _fixture_provider_paths(config_dir)
    if fixture_paths is not None:
        fixtures_root = config_dir / FIXTURES_DIRNAME
        # 只要求「有夹具实现」的提供方必须有夹具：memory 类来源（如 openviking）
        # 由外部服务承载，本仓库不存它的数据快照，夹具缺失是设计如此。
        for provider_id in sorted(set(PROVIDER_CLASSES) & registered):
            if provider_id in fixture_paths:
                continue
            report.fail(
                fixtures_root,
                base,
                f"Provider 已注册但没有夹具：{provider_id}。"
                "config/providers 声明了这个提供方，config/fixtures 下却没有"
                f" provider_id 为 {provider_id} 的夹具，取数时会返回空结果——"
                "注册表说有能力、实际没有数据源，属于不报错的静默失效。"
                f"已有夹具：{'、'.join(sorted(fixture_paths)) or '（无）'}",
            )

        # 反向：夹具里的 provider_id 必须在注册表里存在，否则它既无法被 Spec
        # 引用、也不会被路由取数，是一份不会生效的死配置。
        for provider_id, fixture_path in sorted(fixture_paths.items()):
            if provider_id in registered:
                continue
            report.fail(
                fixture_path,
                base,
                f"夹具的 Provider 未在注册表登记：{provider_id}。"
                "config/providers 下没有"
                f" provider_id 为 {provider_id} 的注册文件，"
                "Spec 无法引用它、路由也不会为它取数，这份夹具不会生效。"
                f"已注册：{'、'.join(sorted(registered)) or '（无）'}",
            )

    # 5. 工具通道闭环：rendering.tools 声明的用途必须能在工具目录里查到工具。
    #    查不到的后果是 A4 只记一条 tool_missing 冲突、清单里没有该工具，
    #    Agent 以为「这个场景不需要取数」，而实际上是配置漏登记。
    tool_catalog = _load_tool_catalog(config_dir)
    if tool_catalog is not None:
        purpose_map = tool_catalog.purpose_map()
        # 工具名唯一性由 ToolCatalog.load_all 保证（同名工具会直接抛 CatalogError），
        # 因此走到这里只需确认装载成功，不必再扫一遍名字。
        for item in loaded:
            for purpose in item.spec.spec.rendering.tools:
                if purpose in TOOLLESS_PURPOSES or purpose in purpose_map:
                    continue
                report.fail(
                    item.path,
                    base,
                    f"rendering.tools 声明了用途 {purpose} 但工具目录无对应工具："
                    "config/tools 下没有任何工具以该用途登记，"
                    "组装阶段会下发一份取不到该能力的工具清单。"
                    f"已登记用途：{'、'.join(sorted(purpose_map)) or '（无）'}。"
                    "若该用途确实不需要工具（例如 relevant_memory），"
                    "请从 rendering.tools 中移除。",
                )

        # 6. 鉴权边界：sources 声明了用途且确有工具承担时，该工具必须声明
        #    非空 authz.scope。空 scope 的只读工具等于没有授权边界，
        #    路由阶段的 scope 校验会被静默跳过，取数退化为免鉴权调用。
        reported_tools: set[str] = set()
        for item in loaded:
            for source in item.spec.spec.context.sources:
                for tool in tool_catalog.by_purpose(source.purpose):
                    if tool.name in reported_tools:
                        continue
                    scope = tool.authz.get("scope")
                    if isinstance(scope, str) and scope.strip():
                        continue
                    reported_tools.add(tool.name)
                    report.fail(
                        tool_catalog.tools_root,
                        base,
                        f"工具 {tool.name} 的 authz.scope 为空："
                        f"Spec {item.spec.metadata.name} 的 sources 声明了用途 "
                        f"{source.purpose}，该用途由这个只读工具承担，"
                        "scope 缺失会让路由阶段跳过鉴权判断，"
                        "只读工具没有鉴权范围等于没有授权边界",
                    )

    # 7. 校验 intent 规则指向的 Profile。规则是热路径入口，指向不存在的场景
    #    会让解析器命中后才发现无 Spec 可加载。
    rules_path = config_dir / "rules" / "intent-rules.yaml"
    if not rules_path.is_file():
        rules_path = config_dir / "rules" / "intent-rules.yml"
    if not rules_path.is_file():
        return

    try:
        payload = yaml.safe_load(rules_path.read_text(encoding="utf-8"))
    except (yaml.YAMLError, OSError):
        return
    rules = payload.get("rules") if isinstance(payload, dict) else None
    if not isinstance(rules, list):
        return

    for index, rule in enumerate(rules, start=1):
        if not isinstance(rule, dict):
            continue
        profile = rule.get("profile")
        status = rule.get("status", "active")
        if not isinstance(profile, str) or status != "active":
            continue
        if profile in known_profiles:
            continue
        report.fail(
            rules_path,
            base,
            f"第 {index} 条规则指向未发布的 Profile：{profile}（status=active）。"
            f"config/specs 下没有该场景目录，已发布场景："
            f"{'、'.join(sorted(known_profiles)) or '（无）'}。"
            "若该场景尚未建设，请把 status 改为 planned；否则补齐 Profile 与 Spec",
        )


def cmd_validate(args: argparse.Namespace) -> int:
    """执行 validate 子命令。

    参数:
        args: argparse 解析结果，需包含 config_dir 与 verbose。

    返回:
        全通过返回 0，存在任一失败返回 1。
    """

    config_dir = Path(args.config_dir).resolve()
    if not config_dir.is_dir():
        # 目录不存在是用法层面的失败，但仍要走报告与汇总：这样退出码、报告行
        # 与结尾计数三者一致，不会出现「0 失败却退出 1」的矛盾输出。
        report = _Report()
        report.fail(
            config_dir,
            config_dir.parent,
            f"配置目录不存在或不是目录：{config_dir}",
        )
        print(report.summary())
        return 1

    report = _Report()

    # 1. 全局配置：后续所有目录约定与缺省预算都来自这里，必须最先校验。
    _check_config(config_dir / CONFIG_FILENAME, config_dir, report)

    # 2. Spec 正文：逐文件校验，全部通过后再做一次注册表级装载。
    specs_root = config_dir / SPECS_DIRNAME
    loaded = _check_spec_files(
        specs_root,
        config_dir,
        report,
        verbose=bool(getattr(args, "verbose", False)),
    )
    if report.failed == 0 and loaded:
        _check_registry(specs_root, config_dir, report)

    # 3. 其余配置资产：逐个文件确认 YAML 可解析。
    _check_aux_assets(config_dir, config_dir, report)

    # 4. 目录结构：工具、度量、提示词三个目录走各自装载器做真实结构校验。
    #    只在语法层全通过时执行：坏 YAML 已在前一步报过，再让装载器报一次
    #    只会让同一处问题在报告里出现两行。
    if report.failed == 0:
        _check_catalogs(config_dir, config_dir, report)

    # 5. Provider 夹具：走 ProviderRegistry.load_all，与 API 启动装配同一路径。
    #    夹具是 W3 新增的配置资产，必须和装配期一样被校验，否则「validate 全绿
    #    但起服务就失败」会在同一种形态上反复复发（W2 的 G2 就是先例）。
    if report.failed == 0:
        _check_fixtures(config_dir, config_dir, report)

    # 6. 交叉引用：Provider 是否注册、注册的 Provider 是否有夹具、夹具是否已在
    #    注册表、工具用途是否有着落、scope 是否为空、规则指向的 Profile 是否存在。
    #    单文件合法不等于整套配置自洽，这一层专门拦「静默降级」类问题。
    if report.failed == 0:
        _check_cross_references(config_dir, config_dir, report, loaded)

    print(report.summary())
    return 0 if report.failed == 0 else 1


def _spec_explain_payload(item: LoadedSpec) -> dict[str, Any]:
    """把装载结果整理成 explain 命令输出的 JSON 结构。

    输出字段固定为 metadata、budget、sources、rendering、content_hash 五项：
    metadata 说明身份与生命周期，budget 说明预算与降级顺序，sources 给出
    来源用途清单，rendering 说明三段式渲染中轮次段与工具段的取值，
    content_hash 是这份内容的稳定摘要（与 Manifest 中的 hash 同源）。

    参数:
        item: 已通过校验的 LoadedSpec。

    返回:
        可直接交给 json.dumps 的字典。
    """

    context = item.spec.spec.context
    rendering = item.spec.spec.rendering
    return {
        # mode 为 json，才能把 date 等类型转成可序列化文本。
        "metadata": item.spec.metadata.model_dump(mode="json"),
        "budget": context.budget.model_dump(mode="json"),
        "sources": [source.purpose for source in context.sources],
        "rendering": {
            "turn": list(rendering.turn),
            "tools": list(rendering.tools),
        },
        "content_hash": item.content_hash,
    }


def cmd_explain(args: argparse.Namespace) -> int:
    """执行 explain 子命令，把解析结果以 JSON 打到标准输出。

    错误信息一律走标准错误，保证标准输出始终是合法 JSON，可以直接重定向给
    jq 或其他工具消费。

    参数:
        args: argparse 解析结果，需包含 spec。

    返回:
        成功返回 0，Spec 装载失败返回 1。
    """

    spec_path = Path(args.spec)
    try:
        item = load_spec_file(spec_path)
    except LoadError as exc:
        print(f"Spec 解析失败：{_single_line(exc.message)}", file=sys.stderr)
        return 1

    print(json.dumps(_spec_explain_payload(item), ensure_ascii=False, indent=2))
    return 0


def cmd_compile(args: argparse.Namespace) -> int:
    """执行 compile 子命令：把场景配置编译成 Profile 产物文件。

    产物写成 out 目录下的 场景名.json（缩进 2、ensure_ascii=False），
    标准输出打印产物路径、spec_hash 与 ttl_seconds 三项。三项都走标准输出：
    这是人直接阅读的编译报告，而 spec_hash 与 ttl_seconds 是核对「这份产物
    对应哪份配置、什么时候该重新编译」的唯一依据，不能只留在文件里。

    编译走与 HTTP 端点完全相同的入口（ContextPipeline 装配加 compile_profile），
    因此「CLI 编出来的」与「接口下发的」不会出现两种产物。

    参数:
        args: argparse 解析结果，需包含 config_dir、scene 与 out。

    返回:
        成功返回 0；配置目录不存在、场景不可装载或写入失败返回 1；
        场景名或输出目录非法返回 2（用法错误）。
    """

    config_dir = Path(args.config_dir).resolve()
    if not config_dir.is_dir():
        print(f"配置目录不存在或不是目录：{config_dir}", file=sys.stderr)
        return 1

    scene = str(args.scene).strip()
    if not scene or "/" in scene or "\\" in scene or ".." in scene:
        print(
            f"场景名非法：{args.scene!r}。场景名取自 Spec 的 metadata.name，"
            "同时充当产物文件名，不允许包含路径分隔符或上跳片段",
            file=sys.stderr,
        )
        return 2

    try:
        pipeline = ContextPipeline.from_config(config_dir)
        loaded = pipeline.registry.require_published(scene)
        profile = compile_profile(
            scene,
            loaded,
            pipeline.router.tool_catalog,
            pipeline.router.measure_catalog,
            prompt_catalog=pipeline.builder.prompt_catalog,
            rules=pipeline.rules,
            # 与 HTTP 端点同源：Provider 声明提供接入通道与接入参数，
            # 不传的话产物会把所有 Provider 标成「只能经 CEP 代理取数」。
            provider_declarations=pipeline.provider_declarations,
        )
    except (CEPError, CatalogError, LoadError) as exc:
        message = getattr(exc, "message", None)
        print(
            f"Profile 编译失败：{_single_line(message if message is not None else exc)}",
            file=sys.stderr,
        )
        return 1

    out_dir = Path(args.out).expanduser().resolve()
    target = out_dir / f"{scene}.json"
    try:
        out_dir.mkdir(parents=True, exist_ok=True)
        target.write_text(
            json.dumps(profile.model_dump(mode="json"), ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
    except OSError as exc:
        print(f"Profile 写入失败：{_single_line(exc)}", file=sys.stderr)
        return 1

    print(f"profile：{target}")
    print(f"spec_hash：{profile.spec_hash}")
    print(f"ttl_seconds：{profile.ttl_seconds}")
    return 0


def _manifest_root(config_dir: Path) -> Path:
    """从全局配置推导 Manifest 账本根目录。

    推导口径与 API 层一致：取 cep.config.yaml 的 manifest_root，相对路径以
    配置目录的上一级为基准（配置里写的是以仓库根为起点的路径，例如 var/manifests）；
    配置缺失或字段非法时回落到内置缺省值。全局配置整体读不出来也不在这里报错：
    评测装配阶段已经装载过一次配置，真正的错误会在那里以更完整的信息暴露。

    参数:
        config_dir: 配置目录。

    返回:
        解析后的绝对账本根目录。
    """

    config: dict[str, Any]
    try:
        config = load_config(config_dir / CONFIG_FILENAME)
    except LoadError:
        config = {}

    raw = config.get("manifest_root")
    if isinstance(raw, str) and raw.strip():
        return (config_dir.parent / raw.strip()).resolve()
    return (config_dir.parent / DEFAULT_MANIFEST_ROOT).resolve()


def cmd_eval(args: argparse.Namespace) -> int:
    """执行 eval 子命令：装载评测集、逐条执行、打印报告并按需落账。

    参数:
        args: argparse 解析结果，需包含 config_dir、suite、run_id、on_date、
            json 与 no_record。

    返回:
        门禁通过返回 0，未通过返回 1；用法错误（日期或运行标识非法）返回 2。
        评测集或装配失败同样返回 1：配置不可确认时不允许给出「通过」的结论。
    """

    config_dir = Path(args.config_dir).resolve()
    try:
        pipeline = ContextPipeline.from_config(config_dir)
    except CEPError as exc:
        print(f"评测装配失败：{_single_line(exc)}", file=sys.stderr)
        return 1

    suite_path = Path(args.suite) if args.suite else (
        config_dir / EVAL_DIRNAME / DEFAULT_SUITE_FILENAME
    )
    try:
        suite = load_suite(suite_path)
    except CEPError as exc:
        print(f"评测集装载失败：{_single_line(exc)}", file=sys.stderr)
        return 1

    on_date: date | None = None
    if args.on_date:
        try:
            on_date = date.fromisoformat(args.on_date)
        except ValueError:
            print(
                f"--on-date 必须是 YYYY-MM-DD 形式的日期，当前值：{args.on_date!r}。"
                "口径生效判断依赖这个基准日，格式含糊会让同一次评测的结果随解释而变",
                file=sys.stderr,
            )
            return 2

    run_id = args.run_id or new_ulid()
    try:
        check_run_id(run_id)
    except ValueError as exc:
        print(f"--run-id 非法：{exc}", file=sys.stderr)
        return 2

    manifest_root = _manifest_root(config_dir)
    runner = EvalRunner(
        pipeline,
        ManifestWriter(manifest_root),
        ManifestReader(manifest_root),
    )
    try:
        run = runner.run(suite, run_id=run_id, on_date=on_date)
    except (CEPError, ValueError) as exc:
        print(f"评测执行失败：{_single_line(exc)}", file=sys.stderr)
        return 1

    if args.json:
        print(render_json(run))
    else:
        print(render_text(run))

    # 先刷标准输出：报告走缓冲、落账信息走标准错误，不刷的话管道里会出现
    # 「路径先于报告」的错序输出，读日志的人会以为报告的标题丢了。
    sys.stdout.flush()

    if not args.no_record:
        # 落账信息一律走标准错误：标准输出要么是给人读的报告、要么是给机器读的
        # JSON，混进一行路径会让 JSON 不再是合法 JSON。
        try:
            path = append_run(eval_runs_root(manifest_root), run, on_date=on_date)
        except (OSError, ValueError) as exc:
            print(f"评测结果落账失败：{_single_line(exc)}", file=sys.stderr)
            return 1
        print(f"评测结果已落账：{path}", file=sys.stderr)

    return 0 if run.gate_passed else 1


def build_parser() -> argparse.ArgumentParser:
    """构造命令行解析器。

    只用标准库 argparse：校验命令会被 CI 与 make 直接调用，少一个第三方依赖
    就少一处安装失败的可能。

    返回:
        已注册全部子命令的 ArgumentParser。
    """

    parser = argparse.ArgumentParser(
        prog="cep",
        description="CEP 企业统一上下文工程平台：配置校验、Spec 解析结果查看与基线评测执行。",
        epilog="示例：cep validate --config-dir ./config --verbose；"
        "cep explain --spec ./config/specs/timeliness-analysis/v1.0.0.yaml；"
        "cep eval --config-dir ../config --json",
    )
    subparsers = parser.add_subparsers(dest="command", metavar="<子命令>")

    validate_parser = subparsers.add_parser(
        "validate",
        help="校验配置目录下的全局配置、Spec、规则类 YAML 与三个目录以及 Provider 夹具的结构",
        description="校验配置目录：全局配置、全部 Spec 正文、rules 与 providers 与 eval 与 "
        "fixtures 的 YAML 语法、tools 与 measures 与 prompts 与 fixtures 的结构，"
        "以及 Provider 与夹具的配对等交叉引用。",
    )
    validate_parser.add_argument(
        "--config-dir",
        required=True,
        metavar="PATH",
        help="配置目录路径，其下应有 cep.config.yaml 与 specs 子目录",
    )
    validate_parser.add_argument(
        "--verbose",
        action="store_true",
        help="额外打印每个 Spec 的 name@version、content_hash 与来源数量",
    )
    validate_parser.set_defaults(handler=cmd_validate)

    explain_parser = subparsers.add_parser(
        "explain",
        help="打印单个 Spec 的解析结果 JSON",
        description="解析单个 Spec 并输出 metadata、budget、sources、rendering 与 content_hash。",
    )
    explain_parser.add_argument(
        "--spec",
        required=True,
        metavar="PATH",
        help="Spec 文件路径，例如 config/specs/<场景名>/<版本号>.yaml",
    )
    explain_parser.set_defaults(handler=cmd_explain)

    compile_parser = subparsers.add_parser(
        "compile",
        help="把场景配置编译成 Profile 产物文件",
        description="按场景名编译 Profile，写成 <out>/<场景名>.json（缩进 2、"
        "ensure_ascii=False），并打印 spec_hash 与 ttl_seconds。"
        "编译走与 GET /v1/profiles/{profile_name} 完全相同的入口，"
        "命令行产物与接口下发不会出现两种形状。",
    )
    compile_parser.add_argument(
        "--scene",
        required=True,
        metavar="NAME",
        help="场景名，取自 Spec 的 metadata.name，例如 timeliness-analysis",
    )
    compile_parser.add_argument(
        "--out",
        required=True,
        metavar="DIR",
        help="产物输出目录，不存在时自动创建；产物文件名为 <场景名>.json",
    )
    compile_parser.add_argument(
        "--config-dir",
        default=DEFAULT_EVAL_CONFIG_DIR,
        metavar="PATH",
        help=f"配置目录路径，默认 {DEFAULT_EVAL_CONFIG_DIR}",
    )
    compile_parser.set_defaults(handler=cmd_compile)

    eval_parser = subparsers.add_parser(
        "eval",
        help="执行基线评测集并输出门禁结论",
        description="装载基线评测集，逐条按用例类型构造执行条件并真的走一遍流水线，"
        "打印中文报告或 JSON，并把本次 EvalRun 追加进 eval-runs 账本。"
        "门禁不通过时退出码为 1，CI 据此拦截。",
    )
    eval_parser.add_argument(
        "--config-dir",
        default=DEFAULT_EVAL_CONFIG_DIR,
        metavar="PATH",
        help=f"配置目录路径，默认 {DEFAULT_EVAL_CONFIG_DIR}",
    )
    eval_parser.add_argument(
        "--suite",
        default=None,
        metavar="PATH",
        help=f"评测集文件路径，默认 <配置目录>/{EVAL_DIRNAME}/{DEFAULT_SUITE_FILENAME}",
    )
    eval_parser.add_argument(
        "--run-id",
        default=None,
        metavar="STR",
        help="本次运行标识，默认自动生成 ULID；它同时是账本文件名",
    )
    eval_parser.add_argument(
        "--on-date",
        default=None,
        metavar="YYYY-MM-DD",
        help="口径生效基准日，默认按调用当天；历史回放时显式指定",
    )
    eval_parser.add_argument(
        "--json",
        action="store_true",
        help="以 JSON 输出评测结果（标准输出只含 JSON）",
    )
    eval_parser.add_argument(
        "--no-record",
        action="store_true",
        help="不把本次结果追加进 eval-runs 账本",
    )
    eval_parser.set_defaults(handler=cmd_eval)

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    """命令行总入口。

    参数:
        argv: 参数列表；为 None 时由 argparse 读取 sys.argv。显式传入便于测试。

    返回:
        进程退出码：0 成功，1 校验失败，2 用法错误。
    """

    parser = build_parser()
    args = parser.parse_args(argv)

    handler = getattr(args, "handler", None)
    if handler is None:
        # 未指定子命令属于用法错误：打印帮助并把退出码定为 2，与 argparse 一致。
        parser.print_help()
        return 2

    return int(handler(args))


if __name__ == "__main__":
    raise SystemExit(main())
