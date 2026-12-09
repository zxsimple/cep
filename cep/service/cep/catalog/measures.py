"""CEP 度量目录：权威指标口径定义的装载与确定性解析。

背景：
    阶段 3 路由需要判断「用户在问哪个指标」，阶段 5 组装需要「该指标当前生效的
    权威口径」。两者都不允许调用模型猜测——模型推断不可复现、无法审计，
    也无法在口径冲突时给出可裁决的结论。因此把口径定义固化为配置即代码，
    解析退化为纯函数式的别名子串匹配。

权威口径唯一性（强校验）：
    一个 measure 最多只能有一个 status 为 active 的版本。若同时出现两个 active
    版本，同一指标就存在两套「当前口径」，组装阶段无法确定性裁决，
    必须报错而不是任选其一。superseded 版本保留完整定义与生效窗口，
    只用于历史时段回放与口径对比，不参与当前口径裁决。

解析只做确定性的子串匹配：
    匹配键为 name 与 aliases，按命中长度降序排列，避免短别名抢先
    （例如「时效」先于「转运时效」命中）。整个过程不涉及任何模型调用，
    同一输入在任意机器、任意时刻都得到同一输出。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

import re
from datetime import date
from pathlib import Path
from typing import ClassVar, Final

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from ..core.types import EvidenceAuthority
from ._load import (
    MEASURE_CATALOG_KIND,
    CatalogDocument,
    iter_yaml_files,
    load_document,
)
from .errors import CatalogError

__all__ = [
    "MEASURE_CATALOG_KIND",
    "MEASURE_STATUSES",
    "MEASURE_STATUS_ACTIVE",
    "MEASURE_STATUS_SUPERSEDED",
    "MEASURE_AUTHORITIES",
    "MeasureVersion",
    "MeasureDef",
    "MeasureCatalog",
]

#: 版本状态：当前生效。同一 measure 内最多一个。
MEASURE_STATUS_ACTIVE: Final[str] = "active"

#: 版本状态：已被替代。仅用于历史回放与口径对比。
MEASURE_STATUS_SUPERSEDED: Final[str] = "superseded"

#: 允许的版本状态集合。
MEASURE_STATUSES: Final[frozenset[str]] = frozenset(
    {MEASURE_STATUS_ACTIVE, MEASURE_STATUS_SUPERSEDED}
)

#: 允许的权威性取值，直接取自 cep.core.types.EvidenceAuthority。
#: 复用核心枚举而不是另立一套字符串，避免同一含义在多处定义后漂移。
MEASURE_AUTHORITIES: Final[frozenset[str]] = frozenset(
    item.value for item in EvidenceAuthority
)

#: 从版本号中提取数字段，用于版本比较。
#: 度量版本号形如 v2.3 / 2.3.1，不带前导 0 的段无法直接用 cep.spec.loader.version_key
#: 比较（该函数只接受 1.0.0 形式，遇到 v2.3 会抛错），因此这里单独提取数字段。
_VERSION_DIGITS = re.compile(r"\d+")


def _version_sort_key(version: str) -> tuple[int, ...]:
    """把版本号转成可比较的整数元组。

    逐段转整数而不是比较字符串：字符串比较会得出 v2.10 小于 v2.9 的错误结论，
    导致取到旧口径。没有数字段的版本号返回空元组（排在最前），
    保证任何输入都有确定结果而不是抛错，避免一个笔误让整份目录无法装载。

    参数:
        version: 版本号，例如 v2.3、2.3.1。

    返回:
        数字段组成的整数元组，例如 v2.3 转为 (2, 3)。
    """

    return tuple(int(part) for part in _VERSION_DIGITS.findall(version))


class MeasureVersion(BaseModel):
    """指标口径的单个版本。

    属性:
        version: 版本号，同一 measure 内唯一。
        status: 版本状态，active 或 superseded。
        valid_from: 生效起始日期；为空表示不限起点。
        valid_to: 生效截止日期（含当日）；为空表示长期有效。
        authority: 证据权威性，默认 authoritative（权威口径）。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    version: str = Field(description="版本号，同一指标内唯一")
    status: str = Field(description="版本状态：active 或 superseded")
    valid_from: date | None = Field(
        default=None,
        description="生效起始日期，为空表示不限起点",
    )
    valid_to: date | None = Field(
        default=None,
        description="生效截止日期（含当日），为空表示长期有效",
    )
    authority: str = Field(
        default=EvidenceAuthority.AUTHORITATIVE.value,
        description="证据权威性，默认 authoritative",
    )

    @field_validator("version")
    @classmethod
    def _check_version(cls, value: str) -> str:
        """版本号不能为空。"""

        if not value:
            raise ValueError(
                "version 不能为空：口径版本是 Manifest 溯源与历史回放的锁定依据，"
                "缺少版本号会让同一口径的不同定义无法区分"
            )
        return value

    @field_validator("status")
    @classmethod
    def _check_status(cls, value: str) -> str:
        """版本状态必须在允许集合内。"""

        if value not in MEASURE_STATUSES:
            raise ValueError(
                f"status 必须为 {' 或 '.join(sorted(MEASURE_STATUSES))}，"
                f"当前值：{value}：active 表示当前口径，superseded 表示已被替代，"
                "其它取值无法参与口径裁决"
            )
        return value

    @field_validator("authority")
    @classmethod
    def _check_authority(cls, value: str) -> str:
        """权威性必须在核心枚举取值内，禁止另造字符串。"""

        if value not in MEASURE_AUTHORITIES:
            raise ValueError(
                f"authority 必须为 {'、'.join(sorted(MEASURE_AUTHORITIES))}，"
                f"当前值：{value}：权威性不可被覆盖，"
                "检索片段与历史记忆不得替代权威口径，取值必须取自统一枚举"
            )
        return value

    @model_validator(mode="after")
    def _check_window(self) -> MeasureVersion:
        """生效窗口必须是合法区间（from 不晚于 to）。

        与 Spec 的 V8 规则同源：窗口倒置会让该版本在任何日期上都不生效，
        表现为「口径突然查不到」而不是配置报错。
        """

        if (
            self.valid_from is not None
            and self.valid_to is not None
            and self.valid_from > self.valid_to
        ):
            raise ValueError(
                f"版本 {self.version} 的生效窗口倒置：valid_from 为 "
                f"{self.valid_from}，晚于 valid_to {self.valid_to}。"
                "窗口倒置会让该版本在任何日期上都不生效，"
                "口径会表现为突然查不到而不是配置报错"
            )
        return self

    def covers(self, on_date: date) -> bool:
        """判断该版本在给定日期是否处于生效窗口内（边界含当日）。

        参数:
            on_date: 待判断的日期。

        返回:
            在窗口内返回 True；窗口任意一侧为空表示该侧不限。
        """

        if self.valid_from is not None and on_date < self.valid_from:
            return False
        if self.valid_to is not None and on_date > self.valid_to:
            return False
        return True


class MeasureDef(BaseModel):
    """单个指标的权威口径定义。

    属性:
        name: 指标标准名，也是口径的唯一主键。
        aliases: 业务口语中的同义说法，用于任务文本的确定性子串命中。
        definition: 口径说明，包含统计粒度等裁决依据。
        versions: 版本序列，按状态与生效窗口描述口径演进。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    name: str = Field(description="指标标准名，目录内唯一")
    aliases: list[str] = Field(
        default_factory=list,
        description="同义说法，用于任务文本的子串命中",
    )
    definition: str = Field(description="口径说明，含统计粒度")
    versions: list[MeasureVersion] = Field(
        min_length=1,
        description="版本序列，至少一个版本，最多一个 active 版本",
    )

    @field_validator("name")
    @classmethod
    def _check_name(cls, value: str) -> str:
        """指标名不能为空。"""

        if not value:
            raise ValueError(
                "name 不能为空：指标名是口径的唯一主键，"
                "留空会让路由与组装都无法定位到该口径"
            )
        return value

    @field_validator("definition")
    @classmethod
    def _check_definition(cls, value: str) -> str:
        """口径说明不能为空。"""

        if not value:
            raise ValueError(
                "definition 不能为空：口径说明是口径冲突时的裁决依据，"
                "缺少说明会让两套口径无法比较"
            )
        return value

    @field_validator("aliases")
    @classmethod
    def _check_aliases(cls, value: list[str]) -> list[str]:
        """别名不能为空字符串。

        空别名会命中任意任务文本（空串是任何字符串的子串），
        导致所有请求都被解析成同一个指标。
        """

        for alias in value:
            if not alias:
                raise ValueError(
                    "aliases 不允许包含空字符串："
                    "空别名是任意字符串的子串，会让所有请求都命中同一个指标"
                )
        return value

    @model_validator(mode="after")
    def _check_versions(self) -> MeasureDef:
        """校验版本序列：版本号唯一，且 active 版本不超过一个。

        active 版本唯一性是权威口径的唯一性约束：同时存在两套「当前口径」时，
        组装阶段无法确定性裁决，只能报错而不是任选其一。
        """

        seen: set[str] = set()
        duplicated: list[str] = []
        for item in self.versions:
            if item.version in seen:
                duplicated.append(item.version)
            seen.add(item.version)

        if duplicated:
            raise ValueError(
                f"指标 {self.name} 存在重复版本号：{'、'.join(sorted(set(duplicated)))}。"
                "同一版本只能声明一次，重复声明会让版本比较与历史回放失去确定结果"
            )

        active = [
            item.version for item in self.versions if item.status == MEASURE_STATUS_ACTIVE
        ]
        if len(active) > 1:
            raise ValueError(
                f"指标 {self.name} 存在 {len(active)} 个 active 版本："
                f"{'、'.join(active)}。一个指标最多只能有一个 active 版本"
                "（权威口径唯一性约束）；同时存在两套当前口径时，"
                "组装阶段无法确定性裁决，请把旧版本改为 superseded 并补上 valid_to"
            )
        return self

    @property
    def active_version(self) -> MeasureVersion | None:
        """当前生效的版本；没有 active 版本时返回 None。

        没有 active 版本是合法状态（例如该指标已停止使用但保留历史定义），
        此时调用方不得自行挑选某个 superseded 版本顶替。
        """

        for item in self.versions:
            if item.status == MEASURE_STATUS_ACTIVE:
                return item
        return None

    def version_on(self, on_date: date) -> MeasureVersion | None:
        """取给定日期上生效的版本。

        优先返回窗口内的 active 版本；若 active 版本不在该日期窗口内，
        退回到窗口内版本号最高的 superseded 版本（用于历史时段回放）。

        参数:
            on_date: 待判断的日期。

        返回:
            窗口内版本；没有任何版本覆盖该日期时返回 None。
        """

        covering = [item for item in self.versions if item.covers(on_date)]
        if not covering:
            return None

        active = [item for item in covering if item.status == MEASURE_STATUS_ACTIVE]
        if active:
            return active[0]

        return max(covering, key=lambda item: _version_sort_key(item.version))


class MeasureCatalogDocument(CatalogDocument):
    """度量目录文件的文档结构（apiVersion / kind / measures）。"""

    _expected_kind: ClassVar[str] = MEASURE_CATALOG_KIND

    kind: str = Field(
        default=MEASURE_CATALOG_KIND,
        description="资源类型，固定为 MeasureCatalog",
    )
    measures: list[MeasureDef] = Field(
        default_factory=list,
        description="指标口径定义列表，name 在整份目录内唯一",
    )


class MeasureCatalog:
    """按指标名与别名索引全部口径定义的只读目录。

    装载语义与 SpecRegistry 一致：构造不做文件 IO，load_all 时先构建完整新索引，
    全部通过后再原子替换引用。任何一处失败都不会留下「装载了一半」的可用状态。

    别名唯一性：
        别名与指标名共同构成查询键空间，因此别名在整个目录内必须唯一，
        且不得与其它指标的标准名相同。否则 get 的返回值取决于注册顺序，
        同一份配置在不同机器上可能解析到不同口径。
    """

    def __init__(self, root: Path) -> None:
        """记录度量目录根路径，初始为空快照。

        参数:
            root: 度量目录，例如 config/measures，其下递归扫描全部 YAML 文件。
        """

        self._root: Path = Path(root)
        # 指标名 → 口径定义。整体替换，绝不原地修改。
        self._measures: dict[str, MeasureDef] = {}
        # 别名 → 指标名。别名与指标名共同构成查询键空间。
        self._aliases: dict[str, str] = {}
        self._loaded: bool = False

    # -- 只读属性 ---------------------------------------------------------

    @property
    def measures_root(self) -> Path:
        """度量目录根路径。"""

        return self._root

    @property
    def is_loaded(self) -> bool:
        """是否已完成过一次成功装载。"""

        return self._loaded

    # -- 装载 -------------------------------------------------------------

    def load_all(self) -> None:
        """扫描并校验目录下全部度量文件后发布新快照。

        异常:
            CatalogError: 目录不存在、任一文件非法、指标名重复，
                或别名与其它指标名／别名冲突。
        """

        new_measures: dict[str, MeasureDef] = {}
        new_aliases: dict[str, str] = {}
        # 指标名 → 来源文件，仅用于重复声明的报错定位。
        origins: dict[str, Path] = {}

        for path in iter_yaml_files(self._root, label="度量目录"):
            document = load_document(
                path,
                MeasureCatalogDocument,
                label="度量目录文件",
            )

            for measure in document.measures:
                self._register_name(measure, path, new_measures, new_aliases, origins)
                self._register_aliases(measure, path, new_measures, new_aliases)

        # 原子指针替换：先完整构建新索引，再一次性替换引用。
        self._measures = new_measures
        self._aliases = new_aliases
        self._loaded = True

    def reload(self) -> None:
        """重新装载全部口径定义，语义等同 load_all。"""

        self.load_all()

    # -- 查询 -------------------------------------------------------------

    def get(self, name_or_alias: str) -> MeasureDef:
        """按指标名或别名取口径定义。

        先按标准名精确匹配，再按别名匹配：标准名是主键，优先级高于别名，
        保证同一份配置在任何情况下都解析到同一个指标。

        参数:
            name_or_alias: 指标标准名或 aliases 中的任一说法。

        返回:
            对应的口径定义。

        异常:
            CatalogError: 指标名与别名都不存在。
        """

        self._ensure_loaded()

        name: str | None = name_or_alias
        if name not in self._measures:
            name = self._aliases.get(name_or_alias)
        if name is None:
            raise CatalogError(
                f"未找到指标 {name_or_alias}：当前可用指标为 "
                f"{'、'.join(self.names()) or '（无）'}。"
                f"口径定义来自 {self._root} 下的全部 YAML 文件，"
                "请确认该指标已登记且名称或别名与配置完全一致",
                path=self._root,
            )
        return self._measures[name]

    def resolve_versions(
        self,
        text: str,
        *,
        on_date: date | None = None,
    ) -> list[MeasureDef]:
        """从任务文本中确定性地解析出被提及的指标。

        实现为纯函数式的子串匹配，绝不调用模型：模型推断不可复现、无法审计，
        也无法在口径冲突时给出可裁决的结论。

        匹配规则:
            1. 匹配键为指标标准名与该指标的全部别名（子串命中即算命中）；
            2. 同一指标命中多个说法时，以最长的命中说法作为排序依据，
               避免短别名抢先（例如「时效」不得排到「转运时效」前面）；
            3. 最终按「命中说法长度降序、指标名升序」排列，保证结果确定。

        参数:
            text: 任务文本，通常是业务人员提出的原始请求。
            on_date: 可选的查询日期。给定时只保留「该日期上存在生效版本」的
                指标，用于判断口径是否处于生效窗口内；为空时不做窗口过滤。

        返回:
            被提及且满足窗口条件的指标定义列表；无命中时为空列表。
        """

        self._ensure_loaded()

        if not text or not text.strip():
            return []

        hits: list[tuple[int, str, MeasureDef]] = []
        for name in self.names():
            measure = self._measures[name]
            surface = _longest_surface(measure, text)
            if surface is None:
                continue
            if on_date is not None and measure.version_on(on_date) is None:
                # 该日期上没有任何版本生效：说明此刻口径尚未发布或已失效，
                # 不能把「未来才生效」的口径当成当前权威依据。
                continue
            hits.append((len(surface), name, measure))

        # 先按命中说法长度降序，再按指标名升序，保证同一输入结果确定。
        hits.sort(key=lambda item: (-item[0], item[1]))
        return [item[2] for item in hits]

    def names(self) -> list[str]:
        """列出全部指标标准名，按字典序升序。"""

        self._ensure_loaded()
        return sorted(self._measures)

    def aliases_of(self, name: str) -> list[str]:
        """列出某指标的别名，按字典序升序。

        参数:
            name: 指标标准名。

        返回:
            别名列表；指标不存在时抛 CatalogError。
        """

        return list(self.get(name).aliases)

    # -- 内部工具 ---------------------------------------------------------

    def _ensure_loaded(self) -> None:
        """未装载时补一次装载，避免读取方拿到空快照后误判为指标不存在。"""

        if not self._loaded:
            self.load_all()

    @staticmethod
    def _register_name(
        measure: MeasureDef,
        path: Path,
        new_measures: dict[str, MeasureDef],
        new_aliases: dict[str, str],
        origins: dict[str, Path],
    ) -> None:
        """把指标标准名登记进新索引，并做重复与冲突检查。

        参数:
            measure: 待登记的指标定义。
            path: 该定义的来源文件，用于报错定位。
            new_measures: 正在构建的「指标名 → 定义」索引。
            new_aliases: 正在构建的「别名 → 指标名」索引。
            origins: 正在构建的「指标名 → 来源文件」索引。

        异常:
            CatalogError: 指标名重复，或该名字已被其它指标用作别名。
        """

        existing = origins.get(measure.name)
        if existing is not None:
            raise CatalogError(
                f"指标名重复：{measure.name} 同时存在于 {existing} 与 {path}。"
                "同一指标只能有一个定义文件，"
                "否则实际生效的口径会随文件遍历顺序变化",
                path=path,
            )

        owner = new_aliases.get(measure.name)
        if owner is not None:
            raise CatalogError(
                f"指标名与别名冲突：{measure.name}（定义于 {path}）已被指标 "
                f"{owner} 用作别名。查询键空间必须唯一，"
                "否则同一个名字会解析到两个不同口径，裁决结果不可复现",
                path=path,
            )

        new_measures[measure.name] = measure
        origins[measure.name] = path

    @staticmethod
    def _register_aliases(
        measure: MeasureDef,
        path: Path,
        new_measures: dict[str, MeasureDef],
        new_aliases: dict[str, str],
    ) -> None:
        """把指标别名登记进新索引，并做唯一性检查。

        别名与标准名相同时跳过（标准名优先，重复登记没有意义）。

        参数:
            measure: 刚登记的指标定义。
            path: 该定义的来源文件，用于报错定位。
            new_measures: 正在构建的「指标名 → 定义」索引。
            new_aliases: 正在构建的「别名 → 指标名」索引。

        异常:
            CatalogError: 别名重复，或别名与其它指标的标准名冲突。
        """

        for alias in measure.aliases:
            if alias == measure.name:
                # 别名与标准名相同属于冗余写法，标准名已能命中，无需登记。
                continue

            owner = new_aliases.get(alias)
            if owner is not None and owner != measure.name:
                raise CatalogError(
                    f"别名冲突：{alias} 同时是指标 {owner} 与 {measure.name} 的别名"
                    f"（后者定义于 {path}）。"
                    "查询键空间必须唯一，否则按别名取口径的结果取决于注册顺序",
                    path=path,
                )

            if alias in new_measures and alias != measure.name:
                raise CatalogError(
                    f"别名与指标名冲突：{alias}（{measure.name} 的别名，定义于 {path}）"
                    f"已是指标 {alias} 的标准名。"
                    "查询键空间必须唯一，否则同一个名字会解析到两个不同口径",
                    path=path,
                )

            new_aliases[alias] = measure.name


def _longest_surface(measure: MeasureDef, text: str) -> str | None:
    """返回该指标在文本中最长的命中说法。

    长短说法同时命中时以最长的为准，用于后续按长度降序排序，
    避免「时效」这类短别名把「转运时效」挤到后面。

    参数:
        measure: 待匹配的指标定义。
        text: 任务文本。

    返回:
        命中说法中最长的一个；同长度时取字典序最小的一个（保证确定）；
        没有任何命中时返回 None。
    """

    candidates = [measure.name, *measure.aliases]
    hits = [candidate for candidate in candidates if candidate and candidate in text]
    if not hits:
        return None
    return min(hits, key=lambda candidate: (-len(candidate), candidate))
