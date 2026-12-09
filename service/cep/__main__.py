"""让 cep 包可直接以 python -m cep 方式执行校验入口。

约定：本文件只做转发，不承载任何业务逻辑。真正的实现集中在 cep.cli，
这样命令行与测试调用的是同一个 main，避免出现「命令行能过、测试跑另一套」的分叉。

常用形式：
    python -m cep validate --config-dir ./config
    python -m cep explain --spec ./config/specs/<场景名>/<版本号>.yaml
"""

from __future__ import annotations

from .cli import main

if __name__ == "__main__":
    raise SystemExit(main())
