"""
路径与环境事实（paths）：本运行时所有「从哪来」的推导集中在这里。

【为什么不写死绝对路径】
本包会被整体搬走：换机器、换 checkout 目录、进容器。写死的路径在搬走那一刻全部失效，
而失效形态是「找不到 MCP server 脚本」这类难以归因的报错。因此代码根一律从本文件
位置向上推导。

【ROOT_HINTS 为什么是宿主的事】
Profile 里的根口令只是几个字，解释权在宿主：同一个口令在不同宿主的目录布局下指向
不同目录。本函数把口令映射成绝对目录后交给 SDK 的锚定函数，Profile 本身仍然不知道
任何路径。不认识的口令由 SDK 报错而不是猜——猜错根会读到另一个「碰巧存在」的文件。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import os
import shutil

# 本文件所在目录（runtime_agentscope）。
MODULE_DIR = os.path.dirname(os.path.abspath(__file__))

# 本包根目录（runtime_agentscope 的上一级，即 runtime/agentscope）。
RUNTIME_ROOT = os.path.dirname(MODULE_DIR)

# 代码根目录（runtime/agentscope 的上一级，即 cep 仓库根）。
# 目录改成 runtime/agentscope 之后多了一层：RUNTIME_ROOT 是 runtime/agentscope，仓库根要再退一级。
CODE_ROOT = os.path.dirname(os.path.dirname(RUNTIME_ROOT))

# 根口令到目录的映射，作为 pathRoots 传给 SDK。
# 缺省口令指向代码根：本仓库的 Profile 都写 cep；runtime 两个口令指向本包，便于把
# Skill 之类的资产放进 runtime/agentscope 自己的目录。
ROOT_HINTS = {
    'cep': CODE_ROOT,
    'cep_code': CODE_ROOT,
    'runtime': RUNTIME_ROOT,
    'runtime_agentscope': RUNTIME_ROOT,
}

# 本运行时自己的隔离 home 目录名：与 DSH、Claude 两个宿主分开，避免一方清缓存时
# 误删另一方的账本。
HOME_DIR_NAME = 'agentscope-runtime'


def resolve_home(explicit=None, env=None):
    """
    推导隔离 home 目录（Profile 缓存与本地账本的根）。

    优先级：显式参数 → CEP_AGENTSCOPE_HOME → CEP_HOME/agentscope-runtime →
    <代码根>/.cep-runtime/agentscope-runtime。
    """
    source = os.environ if env is None else env
    if isinstance(explicit, str) and explicit.strip() != '':
        value = explicit.strip()
        return value if os.path.isabs(value) else os.path.abspath(value)
    for key in ('CEP_AGENTSCOPE_HOME',):
        value = source.get(key)
        if isinstance(value, str) and value.strip() != '':
            return os.path.abspath(value.strip())
    base = source.get('CEP_HOME')
    if isinstance(base, str) and base.strip() != '':
        return os.path.join(os.path.abspath(base.strip()), HOME_DIR_NAME)
    return os.path.join(CODE_ROOT, '.cep-runtime', HOME_DIR_NAME)


def resolve_node_executable(explicit=None):
    """
    裸名 node 的替换值。

    参数: explicit 显式给出的绝对路径（测试与多版本共存时用）。
    返回: 绝对路径，或 None（找不到时保留 Profile 里的裸名，由 PATH 决定）。

    为什么由宿主解析而不是 SDK：SDK 是纯函数，读 PATH 会让两侧算不出同一份计划；
    而宿主知道自己跑在哪个 Node 上。
    """
    if isinstance(explicit, str) and explicit.strip() != '':
        return explicit.strip()
    return shutil.which('node')
