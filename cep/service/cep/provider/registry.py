"""Provider 注册表：把 config/fixtures 下的夹具装配成可用的 Provider 实例。

注册表回答一个问题：某个 provider_id 该由谁来实现、夹具在哪。它与
config/providers 下的声明式注册文件是两个层次：

    - config/providers/*.yaml 声明「如何访问」（端点、Owner、健康检查、
      可选直连端点与鉴权方式），由 ProviderDeclarationRegistry 做结构校验，
      不含数据；
    - config/fixtures/*.yaml 承载「脱敏数据快照」，由本注册表装配成实例。

为什么按 provider_id 而不是文件名装配：
    文件名是运维细节，provider_id 才是全链路（Spec、路由、Manifest）使用的
    稳定标识。按 provider_id 装配时，把 metric.yaml 改名不会影响任何下游；
    反之若按文件名装配，文件名与 provider_id 不一致时会出现「注册表说有，
    路由找不到」的两套口径。

为什么实现类放在模块级常量里：
    新增一个 Provider 只需「加一个实现类 + 在常量里登记 + 放一份夹具」，
    注册表本身不需要改动。这也让「夹具里的 provider_id 没有实现」这类错误
    在装载期就带着已注册清单一起报出来。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Final

import yaml

from .base import FIXTURE_SUFFIXES, FixtureProvider
from .declaration import (
    PROVIDERS_DIRNAME,
    ProviderDeclaration,
    ProviderDeclarationRegistry,
)
from .errors import ProviderError
from .metric import MetricProvider
from .ontology import OntologyProvider
from .rag import RagProvider

__all__ = [
    "FIXTURES_DIRNAME",
    "PROVIDERS_DIRNAME",
    "PROVIDER_REGISTRY_ID",
    "PROVIDER_CLASSES",
    "ProviderRegistry",
]

#: 夹具目录名。相对配置目录，与其他资产目录同级。
FIXTURES_DIRNAME: Final[str] = "fixtures"

#: 注册表自身出错时使用的 provider_id。
#:
#: 目录不存在、目录为空这类问题不属于任何单个提供方，但错误对象必须带
#: provider_id；用一个固定标识占位，监控侧可以直接按它聚合「配置层故障」。
PROVIDER_REGISTRY_ID: Final[str] = "provider_registry"

#: provider_id 到实现类的映射。
#:
#: 只登记已实现的提供方：夹具里出现未登记的 provider_id 时装载失败，
#: 而不是构造出一个「什么都不返回」的占位实现——静默返回空结果会让上层
#: 以为「该来源没有数据」，而实际是「该来源根本没有实现」。
PROVIDER_CLASSES: Final[dict[str, type[FixtureProvider]]] = {
    MetricProvider.provider_id: MetricProvider,
    OntologyProvider.provider_id: OntologyProvider,
    RagProvider.provider_id: RagProvider,
}


class ProviderRegistry:
    """Provider 实例注册表。

    属性:
        _fixtures_root: 夹具根目录。
        _providers: provider_id 到已装载实例的映射，按 provider_id 升序插入。
        _declarations: provider_id 到注册声明（config/providers）的映射。
            直连端点与鉴权方式由运行时从这里读取，装配链本身不用它们取数。
        _loaded: 是否完成过一次成功装载。
    """

    def __init__(self, fixtures_root: Path) -> None:
        """记录夹具根目录，不做任何文件 IO。

        与 cep.catalog 的装载器一致：构造只记路径，load_all 才读盘。
        这样调用方可以先构造、再决定何时装载，测试也不必为「构造」准备磁盘。

        注册声明目录按约定从夹具目录的同级推导（fixtures 的兄弟目录 providers），
        因此调用方仍然只给一个配置目录，不会出现两处路径各写一遍、漏改一处
        就静默装载不到声明的可能。
        """

        self._fixtures_root: Path = Path(fixtures_root)
        self._providers: dict[str, FixtureProvider] = {}
        self._declarations: dict[str, ProviderDeclaration] = {}
        self._loaded: bool = False

    @classmethod
    def from_config(cls, config_dir: Path) -> ProviderRegistry:
        """按配置目录构造注册表，夹具目录固定为 config_dir/fixtures。

        把「夹具在哪」这条约定收敛到一处：调用方只给配置目录，不各自拼路径，
        否则一旦目录调整，漏改的那一处会静默装载不到任何 Provider。
        """

        return cls(Path(config_dir) / FIXTURES_DIRNAME)

    @property
    def fixtures_root(self) -> Path:
        """夹具根目录，用于报错定位与调试。"""

        return self._fixtures_root

    @property
    def providers_root(self) -> Path:
        """注册声明目录，固定为夹具目录的同级 providers 目录。

        与 from_config 的约定同源：注册声明与夹具都挂在同一个配置目录下，
        因此只从夹具目录推导一次，不额外引入第二个路径参数。
        """

        return self._fixtures_root.parent / PROVIDERS_DIRNAME

    @property
    def declarations(self) -> dict[str, ProviderDeclaration]:
        """已装载的注册声明，按 provider_id 升序。

        运行时编译直连 Profile 时从这里取 direct_endpoint 与 auth_mode；
        声明缺失表示该 Provider 不支持直连，运行时应回落到经 CEP 代理取数，
        因此返回空字典不是错误状态。
        """

        if not self._loaded:
            self.load_all()
        return {
            provider_id: self._declarations[provider_id]
            for provider_id in sorted(self._declarations)
        }

    def declaration(self, provider_id: str) -> ProviderDeclaration | None:
        """按 provider_id 取注册声明；未登记时返回 None。

        取数实现与访问声明是两层：实现缺失必须报错（静默为空会让来源看起来
        「没有数据」），而声明缺失只意味着不支持直连，属于合法的降级状态，
        因此这里返回 None 而不是抛异常。
        """

        if not self._loaded:
            self.load_all()
        return self._declarations.get(provider_id)

    @property
    def loaded(self) -> bool:
        """是否已完成装载。未装载时 get 与 ids 会自动补一次装载。"""

        return self._loaded

    def __repr__(self) -> str:
        """调试表示：带上夹具目录与已装载的 provider 数量。"""

        return (
            f"<{type(self).__name__} fixtures_root={str(self._fixtures_root)!r} "
            f"loaded={self._loaded} providers={len(self._providers)}>"
        )

    def load_all(self) -> None:
        """装载夹具目录下的全部 Provider 并逐份校验夹具。

        扫描与装载的顺序固定为按路径升序：同一份配置在任意机器上得到确定的
        装载顺序，否则「重复 provider_id 报的是哪两个文件」会随文件系统遍历
        顺序漂移，报错不可复现。

        注册声明先于夹具校验：夹具只证明「有数据源」，声明才决定「运行时
        怎么访问」。声明里的直连端点写错时，只有在这里拒绝才能让 validate 与
        服务启动阶段拦住；等运行期发起连接才发现，配置评审早已结束。声明目录
        缺失不算失败（不声明访问方式的部署是合法的），此时 declarations 为空。

        异常:
            ProviderError: 目录不存在、目录为空、YAML 非法、provider_id
                缺失或未登记、同一 provider_id 出现两份夹具、夹具内容非法，
                或 config/providers 下的注册声明非法。
        """

        declaration_registry = ProviderDeclarationRegistry(self.providers_root)
        declaration_registry.load_all()

        root = self._fixtures_root
        if not root.is_dir():
            raise ProviderError(
                PROVIDER_REGISTRY_ID,
                f"夹具目录不存在或不是目录：{root}。"
                "请检查全局配置 cep.config.yaml 所在目录下是否有 fixtures 子目录，"
                "缺失时所有来源都取不到数，却不会在配置校验阶段报错",
            )

        candidates = sorted(
            (
                candidate
                for candidate in root.rglob("*")
                if candidate.is_file() and candidate.suffix.lower() in FIXTURE_SUFFIXES
            ),
            key=lambda candidate: str(candidate),
        )
        if not candidates:
            raise ProviderError(
                PROVIDER_REGISTRY_ID,
                f"夹具目录下没有任何 YAML 文件：{root}。"
                "空目录意味着所有 Provider 都没有数据，路由会把每个来源都当成"
                "「已注册但取不到数」，症状是分析结论凭空缺少依据",
            )

        providers: dict[str, FixtureProvider] = {}
        for path in candidates:
            provider_id = self._read_provider_id(path)
            if provider_id in providers:
                raise ProviderError(
                    provider_id,
                    f"provider_id 重复：{path} 与 "
                    f"{providers[provider_id].fixture_path} 声明了同一个 "
                    f"provider_id {provider_id}。同一提供方只能有一份夹具，"
                    "重复时按文件顺序取第一份，另一份的内容会被静默丢弃",
                )

            provider_cls = PROVIDER_CLASSES.get(provider_id)
            if provider_cls is None:
                registered = "、".join(sorted(PROVIDER_CLASSES)) or "（无）"
                raise ProviderError(
                    provider_id,
                    f"夹具的 provider_id 未注册实现：{provider_id}（{path}）。"
                    f"已登记实现：{registered}。"
                    "未登记的提供方无法取数，若静默跳过，Spec 声明的来源会整段缺失"
                    "而不报错",
                )

            provider = provider_cls(path)
            provider.load_all()
            providers[provider_id] = provider

        # 先构建完整新快照再原子替换：任一份夹具非法都不留下「装载了一半」的
        # 可用状态，与 SpecRegistry 的装载语义一致。注册声明与夹具在同一处
        # 一起替换，避免出现「声明已换、夹具还是旧的」的中间态。
        self._providers = providers
        self._declarations = declaration_registry.declarations
        self._loaded = True

    def get(self, provider_id: str) -> FixtureProvider:
        """按 provider_id 取 Provider 实例。

        参数:
            provider_id: 提供方标识。

        返回:
            已装载的 Provider 实例。

        异常:
            ProviderError: 该 provider_id 未注册或未装载。
        """

        if not self._loaded:
            self.load_all()

        provider = self._providers.get(provider_id)
        if provider is None:
            registered = "、".join(self.ids()) or "（无）"
            raise ProviderError(
                provider_id,
                f"Provider 未注册：{provider_id}。已注册：{registered}。"
                "请确认 config/fixtures 下存在声明该 provider_id 的夹具文件；"
                "静默返回空结果会让来源缺失看起来像「该来源没有数据」",
            )
        return provider

    def ids(self) -> list[str]:
        """返回全部已装载的 provider_id，按名字升序。

        升序而不是装载顺序：调用方（日志、校验报告、告警）需要可复现的清单，
        装载顺序会随目录结构变化而变。
        """

        if not self._loaded:
            self.load_all()
        return sorted(self._providers)

    @staticmethod
    def _read_provider_id(path: Path) -> str:
        """只读取夹具的 provider_id，不做全量校验。

        全量校验由具体实现类的 load_all 负责（它才知道条目该有哪些字段）。
        这里先读一份，是为了「按 provider_id 选择实现类」这一步本身需要它。
        代价是每个文件被解析两次，收益是错误归属清晰：文件级错误（语法、
        顶层结构、缺 provider_id）在这里报，字段级错误在实现类里报。
        """

        try:
            text = path.read_text(encoding="utf-8")
        except OSError as exc:
            raise ProviderError(
                PROVIDER_REGISTRY_ID,
                f"夹具无法读取：{path}（{exc.strerror or exc}）",
                cause=exc,
            ) from exc

        try:
            payload: Any = yaml.safe_load(text)
        except yaml.YAMLError as exc:
            raise ProviderError(
                PROVIDER_REGISTRY_ID,
                f"夹具不是合法的 YAML：{path}\n  解析器信息：{exc}",
                cause=exc,
            ) from exc

        if not isinstance(payload, dict):
            raise ProviderError(
                PROVIDER_REGISTRY_ID,
                f"夹具顶层必须是映射（形如 key: value）：{path}，"
                f"实际解析结果为 {type(payload).__name__}。"
                "空文件无法声明 provider_id 与 entries",
            )

        provider_id = payload.get("provider_id")
        if not isinstance(provider_id, str) or not provider_id.strip():
            raise ProviderError(
                PROVIDER_REGISTRY_ID,
                f"夹具缺少非空的 provider_id：{path}。"
                "provider_id 是全链路（Spec、路由、Manifest）使用的稳定标识，"
                "缺失时无法确定该由哪个实现装配",
            )

        return provider_id.strip()
