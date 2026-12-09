"""CEP Spec 版本注册表：启动快照、原子替换与已发布版本约束。

注册表是「配置即代码」在运行时的唯一入口：启动时把配置目录下全部 Spec 装载进
内存快照，之后 Engine 只读快照，不再回读磁盘。这样做的收益是请求路径零文件 IO，
代价是必须显式 reload 才能感知配置变更——这是 V3.2 的有意取舍：

    启动加载快照 + 原子指针替换；处理中的请求锁定旧版本。

原子性实现方式（V3.2 快照 + 原子指针）：
    load_all 先在局部变量里构建完整的新索引，校验全部通过后，再用一次赋值替换
    self._index 引用。Python 的引用赋值是原子操作，因此并发读取方永远只会看到
    「完整的旧快照」或「完整的新快照」，不会看到只装载了一半的中间状态；
    若装载过程中任何一个 Spec 校验失败，旧快照保持不变，服务继续按旧版本工作。

版本排序统一走 cep.spec.loader.version_key（逐段转整数比较），
禁止字符串比较：字符串比较会得出 1.10.0 小于 1.9.0 的结论，导致发版后装载旧版本。
"""

from __future__ import annotations

from pathlib import Path

from ..core.errors import CEPError, CEPErrorCode
from ..core.types import SpecStatus
from .loader import LoadError, LoadedSpec, load_spec_dir, version_key

__all__ = ["SpecRegistry"]


class SpecRegistry:
    """按场景名与版本号索引全部 Spec 的只读注册表。

    内部索引结构为「场景名 → 版本号 → LoadedSpec」，外层键即 Profile 名。
    同一场景的多个版本全部保留（只增不删），由 status 决定哪个版本可被装载：
    draft 编辑评审中，published 可装载，deprecated 仅供历史回放。
    """

    def __init__(self, specs_root: Path) -> None:
        """记录 Spec 根目录，初始为空快照。

        构造函数不做文件 IO：装载时机由调用方显式控制（启动流程调用 load_all），
        这样「启动即报错」的失败点出现在装配阶段而不是对象构造阶段，
        便于在测试中用空目录构造注册表。get 等读取方法在未装载时会自动补一次装载。

        参数:
            specs_root: Spec 根目录，例如 config/specs，其下按场景名分目录。
        """

        self._root: Path = Path(specs_root)
        # 场景名 → 版本号 → 装载结果。整体替换，绝不原地修改（见模块说明）。
        self._index: dict[str, dict[str, LoadedSpec]] = {}
        self._loaded: bool = False

    # -- 只读属性 ---------------------------------------------------------

    @property
    def specs_root(self) -> Path:
        """Spec 根目录。"""

        return self._root

    @property
    def is_loaded(self) -> bool:
        """是否已完成过一次成功装载。"""

        return self._loaded

    # -- 装载 -------------------------------------------------------------

    def load_all(self) -> None:
        """扫描并校验全部 Spec 后发布新快照。

        任一 Spec 校验失败即抛 LoadError（启动即报错），此时旧快照保持不变，
        不会出现「部分新、部分旧」的可用状态。

        异常:
            LoadError: 根目录不存在、任一 Spec 非法，或出现重复的 name 加 version。
        """

        loaded = load_spec_dir(self._root)

        new_index: dict[str, dict[str, LoadedSpec]] = {}
        for item in loaded:
            versions = new_index.setdefault(item.name, {})
            existing = versions.get(item.version)
            if existing is not None:
                # 同一场景同一版本出现两次，说明配置目录里有重复文件（例如同时放了
                # .yaml 与 .yml）。此时无法判断以哪一份为准，必须报错而不是后者覆盖前者。
                raise LoadError(
                    f"Spec 版本重复：{item.name}@{item.version} 同时存在于 "
                    f"{existing.path} 与 {item.path}。"
                    "同一场景的同一版本只能有一个文件，否则内容摘要与缓存键会指向不确定的内容",
                    path=item.path,
                )
            versions[item.version] = item

        # 原子指针替换：先完整构建新索引，再一次性替换引用。
        self._index = new_index
        self._loaded = True

    def reload(self) -> None:
        """重新装载全部 Spec，并以原子替换的方式发布新快照。

        语义等同 load_all，单独保留该方法名是为了让热更新调用点明确表达意图：
        旧快照在处理中的请求继续可用，新请求从下一次读取开始看到新版本。
        """

        self.load_all()

    # -- 查询 -------------------------------------------------------------

    def get(self, name: str, version: str | None = None) -> LoadedSpec:
        """按场景名取 Spec；version 为空时取已发布的最高版本。

        参数:
            name: 场景名（metadata.name）。
            version: 版本号；为 None 时在该场景的 published 版本中取最高版本。

        返回:
            对应的 LoadedSpec。显式指定版本时不校验状态，状态约束由
            require_published 负责。

        异常:
            CEPError: 场景不存在、指定版本不存在，或未指定版本时没有任何 published 版本。
        """

        self._ensure_loaded()

        versions = self._index.get(name)
        if not versions:
            raise CEPError(
                CEPErrorCode.SPEC_VERSION_INVALID,
                f"未找到场景 {name} 的任何 Spec 版本：请确认 {self._root} 下存在该场景"
                "目录，且目录内有已通过校验的版本文件",
                details={
                    "name": name,
                    "version": version,
                    "specs_root": str(self._root),
                    "known_names": sorted(self._index),
                },
            )

        if version is None:
            return self._highest_published(name, versions)

        item = versions.get(version)
        if item is None:
            raise CEPError(
                CEPErrorCode.SPEC_VERSION_INVALID,
                f"未找到 {name} 的版本 {version}：当前可用版本 "
                f"{'、'.join(self._sorted_versions(versions))}。"
                "版本号需与文件名及 metadata.version 完全一致",
                details={
                    "name": name,
                    "version": version,
                    "available_versions": self._sorted_versions(versions),
                },
            )
        return item

    def require_published(self, name: str, version: str | None = None) -> LoadedSpec:
        """取已发布版本的 Spec，供 Engine 组装上下文使用。

        与 get 的唯一区别是强制状态为 published：draft 仍在编辑评审，
        deprecated 仅供历史回放，二者都不得进入实时上下文组装。

        参数:
            name: 场景名（metadata.name）。
            version: 版本号；为 None 时取已发布的最高版本。

        返回:
            状态为 published 的 LoadedSpec。

        异常:
            CEPError: 场景或版本不存在，或目标版本不是 published 状态。
        """

        item = self.get(name, version)

        if item.status != SpecStatus.PUBLISHED:
            raise CEPError(
                CEPErrorCode.SPEC_VERSION_INVALID,
                f"Spec {name}@{item.version} 当前状态为 {item.status.value}，"
                "Engine 只能加载已发布且有效版本（published）；"
                "draft 仍在编辑评审，deprecated 仅供历史回放与审计，"
                "二者都不得进入实时上下文组装",
                details={
                    "name": name,
                    "version": item.version,
                    "status": item.status.value,
                    "path": str(item.path),
                },
            )
        return item

    def list_profiles(self) -> list[str]:
        """列出已装载的场景（Profile）名，按字典序升序。

        Profile 与 Spec 是「一场景多版本」的关系，因此这里返回的是场景名集合，
        不展开版本；取具体版本请用 get 或 require_published。
        """

        self._ensure_loaded()
        return sorted(self._index)

    def versions_of(self, name: str) -> list[str]:
        """列出某场景的全部版本号，按语义化版本升序（数值比较）。

        参数:
            name: 场景名。

        返回:
            版本号列表；场景不存在时返回空列表。
        """

        self._ensure_loaded()
        return self._sorted_versions(self._index.get(name, {}))

    # -- 内部工具 ---------------------------------------------------------

    def _ensure_loaded(self) -> None:
        """未装载时补一次启动装载，避免读取方拿到空快照后误判为版本不存在。"""

        if not self._loaded:
            self.load_all()

    def _highest_published(
        self, name: str, versions: dict[str, LoadedSpec]
    ) -> LoadedSpec:
        """在给定场景的版本集合中取 published 状态的最高版本。

        参数:
            name: 场景名，仅用于拼装错误信息。
            versions: 该场景的「版本号 → 装载结果」映射。

        返回:
            published 版本中版本号最高的一项。

        异常:
            CEPError: 该场景没有任何 published 版本。
        """

        published = [
            item for item in versions.values() if item.status == SpecStatus.PUBLISHED
        ]
        if not published:
            statuses = "、".join(
                f"{version}:{versions[version].status.value}"
                for version in self._sorted_versions(versions)
            )
            raise CEPError(
                CEPErrorCode.SPEC_VERSION_INVALID,
                f"场景 {name} 没有任何 published 版本，当前版本状态：{statuses}。"
                "Engine 只能加载已发布且有效版本（published），"
                "请确认版本已经过评审并标记为 published",
                details={
                    "name": name,
                    "statuses": statuses,
                    "available_versions": self._sorted_versions(versions),
                },
            )

        # 版本号必须按数值比较，字符串比较会让 1.10.0 被判定小于 1.9.0。
        # 同主版本时正式版优先于预发布版（1.1.0 优于 1.1.0-draft）：
        # version_key 剥离了 -pre 后缀，两者键相同，若不显式裁决就会由目录
        # 遍历顺序决定，导致同一份配置在不同机器上装载到不同版本。
        return max(
            published,
            key=lambda item: (version_key(item.version), _release_precedence(item.version)),
        )

    @staticmethod
    def _sorted_versions(versions: dict[str, LoadedSpec]) -> list[str]:
        """把版本号按语义化数值升序排列，供提示与审计使用。"""

        return sorted(versions, key=version_key)


def _release_precedence(version: str) -> int:
    """返回版本号的发布优先级：正式版高于预发布版。

    version_key 会剥离 -pre 与 +build 后缀，因此 1.1.0 与 1.1.0-draft 得到
    相同的数值键。若不多加一层裁决，最高版本的选取就取决于目录遍历顺序，
    同一份配置在不同机器上可能装载到不同版本，Manifest 也就无法复现。

    参数:
        version: 形如 1.0.0 / 1.1.0-draft / 1.1.0+build7 的版本号。

    返回:
        正式版返回 1，预发布或带构建元数据的版本返回 0。
    """

    return 0 if ("-" in version or "+" in version) else 1
