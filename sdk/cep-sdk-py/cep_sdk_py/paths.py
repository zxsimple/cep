"""
路径形态判定（paths）：决定「哪个参数该被锚定到根目录」。

【为什么只看形态，不看是否存在】
build_mount_plan 是纯函数，不能读盘：判一个参数是不是路径只能靠它长什么样。
这恰好也是契约要求的方向（DECISIONS D4）：只锚定「像路径的」参数。

【为什么不能把所有权当路径】
旧实现是「非绝对路径一律拼到根」，于是 --port 被拼成 /repo/--port、
8010 被拼成 /repo/8010。任何带开关参数的 MCP 服务端都会被拼坏，而错误信息
指向一个不存在的路径，很难查。因此这里排除了：
  - 以短横线开头的开关；
  - 以波浪线开头的家目录写法（不知道宿主家目录，拼了也是错的）；
  - URL（含 scheme 加两个斜杠）；
  - 纯版本号（0.3.337 不能被当成扩展名）。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import re

# 版本号形态：只由数字与点组成，且至少一个点。
_VERSION_PATTERN = re.compile(r'^[0-9]+(\.[0-9]+)+$')

# URL 形态：带 scheme 加两个斜杠。
_URL_PATTERN = re.compile(r'^[A-Za-z][A-Za-z0-9+.-]*://')

# Windows 盘符形态。
_WINDOWS_DRIVE_PATTERN = re.compile(r'^[A-Za-z]:[\\/]')

# 扩展名形态：只由字母与数字组成。
_EXTENSION_PATTERN = re.compile(r'^[A-Za-z0-9]+$')


def is_absolute_like(value):
    """判断是否绝对路径（POSIX 或 Windows 盘符）。"""
    if not isinstance(value, str):
        return False
    if value.startswith('/') or value.startswith('\\'):
        return True
    return _WINDOWS_DRIVE_PATTERN.match(value) is not None


def looks_like_path(value):
    """
    判断一个字符串是否「像路径」。

    成立条件（必须同时满足）：
      - 非空，且不以短横线或波浪线开头；
      - 不是 URL；
      - 含路径分隔符，或以「像扩展名」的后缀结尾（后缀不能是纯数字版本号）。
    """
    if not isinstance(value, str):
        return False
    text = value.strip()
    if text == '':
        return False
    if text.startswith('-') or text.startswith('~'):
        return False
    if _URL_PATTERN.match(text) is not None:
        return False
    if _WINDOWS_DRIVE_PATTERN.match(text) is not None:
        return True
    if text.startswith('/') or text.startswith('\\'):
        return True
    if '/' in text or '\\' in text:
        return True
    if _VERSION_PATTERN.match(text) is not None:
        return False
    dot_index = text.rfind('.')
    if dot_index <= 0 or dot_index == len(text) - 1:
        return False
    return _EXTENSION_PATTERN.match(text[dot_index + 1:]) is not None


def join_path(root, relative):
    """
    按 POSIX 分隔符拼接两段路径（不依赖宿主的路径实现，保证两种语言结果一致）。

    刻意不用 os.path.join：它会按宿主平台换分隔符，Windows 上拼出来的反斜杠
    会让同一份 Profile 在两种宿主上得到不同的接入计划。
    """
    base = root if isinstance(root, str) else ''
    base = re.sub(r'[\\/]+$', '', base)
    rest = relative if isinstance(relative, str) else str(relative)
    rest = re.sub(r'^\./', '', rest)
    if base == '':
        return rest
    return base + '/' + rest


def anchor_path(value, root):
    """
    锚定一个「像路径」的参数；不像路径、或已是绝对路径时原样返回。

    root 为 None 表示调用方没有提供锚点（未给 pathRoots，或配置没有 root_hint）：
    此时不做任何拼接，因为「不知道根」时猜一个比不拼更糟。
    """
    if not isinstance(value, str):
        return value
    if root is None or root == '':
        return value
    if looks_like_path(value) is False:
        return value
    if is_absolute_like(value):
        return value
    return join_path(root, value)


def anchor_declared_path(value, root):
    """锚定一个「按定义就是路径」的值（例如 Skill 的文件路径），不做形态判定。"""
    if not isinstance(value, str):
        return value
    if root is None or root == '':
        return value
    if is_absolute_like(value):
        return value
    return join_path(root, value)
