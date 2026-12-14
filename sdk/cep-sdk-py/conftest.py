"""pytest 的路径准备：让 cep_sdk_py 与 scripts 下的脚本无需安装即可被导入。"""

import os
import sys

PACKAGE_ROOT = os.path.dirname(os.path.abspath(__file__))

for candidate in (PACKAGE_ROOT, os.path.join(PACKAGE_ROOT, 'scripts')):
    if candidate not in sys.path:
        sys.path.insert(0, candidate)
