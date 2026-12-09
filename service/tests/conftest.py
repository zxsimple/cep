"""CEP 服务端测试套件的共享 fixture。

设计约定：
    - 所有路径都从本文件的绝对位置推导，不依赖执行测试时的当前工作目录，
      因此任意机器、任意目录下都能直接跑通，无需设置环境变量。
    - 只提供「真实仓库资产」的入口，不在 fixture 里 mock 任何业务逻辑：
      被测代码必须真跑 pydantic 校验，否则规则回归测不出来。
    - 需要临时目录的用例统一使用 pytest 内置的 tmp_path，本文件不提供。

约定：注释与错误信息使用中文，标识符使用英文。
"""

from __future__ import annotations

from pathlib import Path

import pytest

from cep.provider import ProviderRegistry
from cep.spec.registry import SpecRegistry


@pytest.fixture(scope="session")
def repo_root() -> Path:
    """仓库根目录，即 context-engineering-platform 的绝对路径。

    本文件位于 <仓库根目录>/service/tests/conftest.py，
    因此向上三级即为仓库根目录。
    """

    return Path(__file__).resolve().parents[2]


@pytest.fixture(scope="session")
def service_root(repo_root: Path) -> Path:
    """Python 服务根目录，即 cep 包所在目录。

    命令行用例以子进程方式运行时，需要把它同时作为工作目录与导入路径，
    保证子进程导入的是被测代码而不是别处的同名包。
    """

    return repo_root / "service"


@pytest.fixture(scope="session")
def config_dir(repo_root: Path) -> Path:
    """配置目录，其下应有 cep.config.yaml 与 specs 子目录。"""

    return repo_root / "config"


@pytest.fixture(scope="session")
def valid_spec_path(config_dir: Path) -> Path:
    """一份确定合法的真实 Spec 文件。

    对应 config/specs/timeliness-analysis/v1.0.0.yaml，用于装载与
    版本注册表的正向用例；需要构造非法 Spec 时另在 tmp_path 中拼装。
    """

    return config_dir / "specs" / "timeliness-analysis" / "v1.0.0.yaml"


@pytest.fixture(scope="session")
def snapshot_dir(service_root: Path) -> Path:
    """快照基线目录，即 tests/snapshots。

    目录本身不在这里创建：首次生成基线的动作由 tests/snapshot_utils.py 负责，
    这样「目录不存在」与「基线不存在」走同一条生成路径，不会出现测试因目录
    缺失而失败、或因目录为空而静默通过两种表现。
    """

    return service_root / "tests" / "snapshots"


@pytest.fixture()
def registry(config_dir: Path) -> SpecRegistry:
    """已装载真实配置目录的版本注册表。

    使用函数级作用域而不是会话级：注册表内部持有可变的版本索引快照，
    用例若触发 reload 不应影响其它用例，每个用例都从干净状态开始。
    """

    instance = SpecRegistry(config_dir / "specs")
    instance.load_all()
    return instance


@pytest.fixture()
def provider_registry(config_dir: Path) -> ProviderRegistry:
    """已装载真实夹具的 Provider 注册表。

    夹具本身就是配置资产：三个 Provider 的条目全部来自 config/fixtures，
    因此这里直接用真实配置目录装配，不在用例里手工拼条目，也不 mock YAML
    解析或 pydantic 校验。函数级作用域与 registry 一致：注册表实例持有可变
    的条目快照，用例之间不应互相影响。
    """

    instance = ProviderRegistry.from_config(config_dir)
    instance.load_all()
    return instance
