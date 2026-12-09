"""cep.spec.registry 的版本注册表测试。

重点验证三条容易出错的约定：
    - 真实配置目录必须能整体装载成功，且 get 在不指定版本时取到已发布最高版本；
    - 版本号必须按数值逐段比较，1.10.0 大于 1.9.0（字符串比较会得出相反结论，
      发版后装载到旧版本，是本模块最典型的回归点）；
    - 未发布（draft）版本与不存在的场景都必须抛 CEPError 且错误码为
      SPEC_VERSION_INVALID，不能静默退回其它版本。

约定：注释与断言信息使用中文，标识符使用英文。
"""

from __future__ import annotations

from pathlib import Path

import pytest

from cep.core import CEPError, CEPErrorCode
from cep.spec.loader import LoadError, LoadedSpec
from cep.spec.registry import SpecRegistry

#: 最小合法 Spec 的 YAML 模板。
#:
#: 刻意只保留 W1 必需字段：预算、一个 critical 来源、三段式渲染。
#: 这样用例里改 status 或 version 时不会被其它规则的噪声干扰。
SPEC_TEMPLATE: str = """apiVersion: cep/v3
kind: ContextSpec
metadata:
  name: {name}
  version: {version}
  owner: 时效分析组
  status: {status}
spec:
  context:
    budget:
      max_input: 12000
      output_reserve: 3000
      degrade_order: [optional_memory, important_case_summary]
    sources:
      - provider: metric_platform
        purpose: metric_definitions
        criticality: critical
  rendering:
    stable: [role_and_constraints]
    turn: [task_context]
    tools: [metric_definitions]
"""


def write_spec(
    specs_root: Path,
    name: str,
    version: str,
    *,
    status: str = "published",
) -> Path:
    """在 specs_root 下按「场景名/v版本号.yaml」写一份最小合法 Spec。

    参数:
        specs_root: Spec 根目录，例如 tmp_path 下的 specs。
        name: 场景名，对应 metadata.name。
        version: 语义化版本号，同时作为文件名的一部分。
        status: 生命周期状态，默认 published。

    返回:
        写入的文件路径。
    """

    target = specs_root / name / f"v{version}.yaml"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(
        SPEC_TEMPLATE.format(name=name, version=version, status=status),
        encoding="utf-8",
    )
    return target


# ---------------------------------------------------------------------------
# 真实配置目录
# ---------------------------------------------------------------------------


def test_load_real_config_succeeds(
    registry: SpecRegistry,
    config_dir: Path,
) -> None:
    """真实配置目录必须整体装载成功，并建立正确的场景与版本索引。"""

    assert registry.is_loaded is True
    assert registry.specs_root == config_dir / "specs"
    assert registry.list_profiles() == ["timeliness-analysis"]
    assert registry.versions_of("timeliness-analysis") == ["1.0.0"]


def test_get_without_version_returns_1_0_0(
    registry: SpecRegistry,
    valid_spec_path: Path,
) -> None:
    """不指定版本时必须取到当前唯一已发布版本 1.0.0。"""

    item = registry.get("timeliness-analysis")

    assert isinstance(item, LoadedSpec)
    assert item.name == "timeliness-analysis"
    assert item.version == "1.0.0"
    assert item.is_published is True
    assert item.path.resolve() == valid_spec_path.resolve()
    assert item.content_hash.startswith("sha256:")


def test_get_with_explicit_version(registry: SpecRegistry) -> None:
    """显式指定版本时返回同一份装载结果。"""

    assert registry.get("timeliness-analysis", "1.0.0").version == "1.0.0"


def test_require_published_returns_published(registry: SpecRegistry) -> None:
    """已发布版本可被 Engine 直接装载。"""

    item = registry.require_published("timeliness-analysis")

    assert item.version == "1.0.0"
    assert item.is_published is True


def test_explicit_version_does_not_check_status(
    tmp_path: Path,
) -> None:
    """get 显式指定版本时不校验状态，状态约束由 require_published 承担。"""

    specs_root = tmp_path / "specs"
    write_spec(specs_root, "draft-scene", "1.0.0", status="draft")

    registry = SpecRegistry(specs_root)
    registry.load_all()

    assert registry.get("draft-scene", "1.0.0").version == "1.0.0"


# ---------------------------------------------------------------------------
# 版本排序：必须按数值比较
# ---------------------------------------------------------------------------


def test_version_sorting_is_numeric_not_lexicographic(tmp_path: Path) -> None:
    """1.10.0 必须大于 1.9.0：字符串比较会得出 1.10.0 更小的错误结论。"""

    specs_root = tmp_path / "specs"
    write_spec(specs_root, "version-order-case", "1.9.0")
    write_spec(specs_root, "version-order-case", "1.10.0")

    registry = SpecRegistry(specs_root)
    registry.load_all()

    # 版本列表本身必须按数值升序，1.10.0 排在 1.9.0 之后。
    assert registry.versions_of("version-order-case") == ["1.9.0", "1.10.0"]

    # 关键断言：不指定版本时取到的必须是 1.10.0 而不是 1.9.0。
    assert registry.get("version-order-case").version == "1.10.0"
    assert (
        registry.require_published("version-order-case").version == "1.10.0"
    )


def test_version_sorting_handles_multi_digit_segments(tmp_path: Path) -> None:
    """多位数版本段同样按数值比较：1.2.0 小于 1.10.0 小于 1.100.0。"""

    specs_root = tmp_path / "specs"
    for version in ("1.100.0", "1.2.0", "1.10.0"):
        write_spec(specs_root, "multi-digit-case", version)

    registry = SpecRegistry(specs_root)
    registry.load_all()

    assert registry.versions_of("multi-digit-case") == [
        "1.2.0",
        "1.10.0",
        "1.100.0",
    ]
    assert registry.get("multi-digit-case").version == "1.100.0"


def test_highest_published_skips_draft(tmp_path: Path) -> None:
    """取最高已发布版本时必须跳过 draft，不能把 draft 当成候选。"""

    specs_root = tmp_path / "specs"
    write_spec(specs_root, "mixed-status-case", "1.0.0", status="published")
    write_spec(specs_root, "mixed-status-case", "2.0.0", status="draft")

    registry = SpecRegistry(specs_root)
    registry.load_all()

    assert registry.versions_of("mixed-status-case") == ["1.0.0", "2.0.0"]
    assert registry.get("mixed-status-case").version == "1.0.0"


# ---------------------------------------------------------------------------
# draft 版本必须被 require_published 拒绝
# ---------------------------------------------------------------------------


def test_require_published_rejects_draft(tmp_path: Path) -> None:
    """draft 版本仍在编辑评审，require_published 必须抛 SPEC_VERSION_INVALID。"""

    specs_root = tmp_path / "specs"
    write_spec(specs_root, "draft-scene", "1.0.0", status="draft")

    registry = SpecRegistry(specs_root)
    registry.load_all()

    with pytest.raises(CEPError) as excinfo:
        registry.require_published("draft-scene", "1.0.0")

    error = excinfo.value
    assert error.code is CEPErrorCode.SPEC_VERSION_INVALID
    assert error.retryable is False
    assert error.allow_continue is False
    assert "draft" in str(error)
    assert error.details["name"] == "draft-scene"
    assert error.details["version"] == "1.0.0"
    assert error.details["status"] == "draft"


def test_get_without_version_raises_when_no_published(
    tmp_path: Path,
) -> None:
    """未指定版本且没有任何 published 版本时，必须报错而不是退回 draft。"""

    specs_root = tmp_path / "specs"
    write_spec(specs_root, "draft-only-case", "1.0.0", status="draft")

    registry = SpecRegistry(specs_root)
    registry.load_all()

    with pytest.raises(CEPError) as excinfo:
        registry.get("draft-only-case")

    error = excinfo.value
    assert error.code is CEPErrorCode.SPEC_VERSION_INVALID
    assert error.details["name"] == "draft-only-case"
    assert error.details["available_versions"] == ["1.0.0"]


def test_require_published_rejects_deprecated(tmp_path: Path) -> None:
    """deprecated 版本仅供历史回放，同样不得进入实时上下文组装。"""

    specs_root = tmp_path / "specs"
    write_spec(specs_root, "deprecated-scene", "1.0.0", status="deprecated")

    registry = SpecRegistry(specs_root)
    registry.load_all()

    with pytest.raises(CEPError) as excinfo:
        registry.require_published("deprecated-scene", "1.0.0")

    assert excinfo.value.code is CEPErrorCode.SPEC_VERSION_INVALID
    assert excinfo.value.details["status"] == "deprecated"


# ---------------------------------------------------------------------------
# 不存在的场景与版本
# ---------------------------------------------------------------------------


def test_get_unknown_name_raises_cep_error(registry: SpecRegistry) -> None:
    """不存在的场景必须抛 CEPError，并列出当前已知场景便于排查拼写。"""

    with pytest.raises(CEPError) as excinfo:
        registry.get("不存在的场景")

    error = excinfo.value
    assert error.code is CEPErrorCode.SPEC_VERSION_INVALID
    assert error.details["name"] == "不存在的场景"
    assert "timeliness-analysis" in error.details["known_names"]
    assert "未找到场景" in str(error)


def test_get_unknown_version_raises_cep_error(registry: SpecRegistry) -> None:
    """场景存在但版本不存在时，必须报错并列出可用版本。"""

    with pytest.raises(CEPError) as excinfo:
        registry.get("timeliness-analysis", "9.9.9")

    error = excinfo.value
    assert error.code is CEPErrorCode.SPEC_VERSION_INVALID
    assert error.details["version"] == "9.9.9"
    assert error.details["available_versions"] == ["1.0.0"]
    assert "9.9.9" in str(error)


def test_versions_of_unknown_name_returns_empty(registry: SpecRegistry) -> None:
    """versions_of 对未知场景返回空列表，不抛异常（用于探测）。"""

    assert registry.versions_of("不存在的场景") == []


# ---------------------------------------------------------------------------
# 装载失败与重复版本
# ---------------------------------------------------------------------------


def test_load_all_raises_on_duplicate_version(tmp_path: Path) -> None:
    """同一场景同一版本出现两份文件时，必须报错而不是后者覆盖前者。"""

    specs_root = tmp_path / "specs"
    write_spec(specs_root, "duplicate-case", "1.0.0", status="published")
    # 同时放一份 .yml，触发 name 加 version 重复。
    duplicate = Path(
        write_spec(specs_root, "duplicate-case", "1.0.0", status="published")
    ).with_suffix(".yml")
    duplicate.write_text(
        SPEC_TEMPLATE.format(
            name="duplicate-case",
            version="1.0.0",
            status="published",
        ),
        encoding="utf-8",
    )

    registry = SpecRegistry(specs_root)

    with pytest.raises(LoadError) as excinfo:
        registry.load_all()

    assert "重复" in str(excinfo.value)


def test_load_all_keeps_old_snapshot_on_failure(tmp_path: Path) -> None:
    """装载失败时旧快照必须保持不变，避免出现只装载了一半的可用状态。"""

    specs_root = tmp_path / "specs"
    write_spec(specs_root, "stable-scene", "1.0.0", status="published")

    registry = SpecRegistry(specs_root)
    registry.load_all()
    assert registry.get("stable-scene").version == "1.0.0"

    # 追加一个非法 Spec 后 reload：必须抛错，且旧快照仍然可用。
    broken = specs_root / "broken-scene" / "v1.0.0.yaml"
    broken.parent.mkdir(parents=True, exist_ok=True)
    broken.write_text("apiVersion: cep/v2\nkind: ContextSpec\n", encoding="utf-8")

    with pytest.raises(LoadError):
        registry.reload()

    assert registry.get("stable-scene").version == "1.0.0"
    assert registry.list_profiles() == ["stable-scene"]


def test_load_dir_missing_raises(tmp_path: Path) -> None:
    """Spec 根目录不存在时必须报错，而不是当成空索引静默通过。"""

    registry = SpecRegistry(tmp_path / "not-exist")

    with pytest.raises(LoadError) as excinfo:
        registry.load_all()

    assert "不存在" in str(excinfo.value)
