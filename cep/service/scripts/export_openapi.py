"""导出 CEP 平台的 OpenAPI 契约，并提供契约漂移检查。

两个用途：

    默认模式  重新生成仓库根目录下的 openapi.json，并打印路径数、schema 数与
              输出位置。任何人改了路由、请求体或响应模型，都必须跑一次并提交，
              契约文件是评审对象，不是构建产物。

    --check  只比对现有 openapi.json 与当前代码生成的结果，不一致则退出码 1，
              并打印差异摘要（新增或删除了哪些路径、哪些 schema）。这是 CI 的
              闸门：对应 09 计划 §2.3 的类型漂移防护，防的是「代码里加了字段，
              契约文件没跟上，客户端照着旧契约写代码」这类静默破坏。

为什么差异摘要只报路径与 schema 名：
    OpenAPI 的结构嵌套很深，逐字段 diff 的输出会长到没人看。路径与 schema 名
    已经能回答「这次改动动了哪个接口、哪份数据结构」，需要看细节时直接看
    git diff openapi.json 即可。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, Final

# 让脚本能以「service/scripts/export_openapi.py」的方式直接运行：
# 直接运行时 sys.path[0] 是 scripts 目录，不含 service 根目录，
# 因此这里显式把 service 根目录插到最前面，保证导入的是仓库内的 cep 包。
SERVICE_ROOT: Final[Path] = Path(__file__).resolve().parents[1]
if str(SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVICE_ROOT))

from cep.api import create_app  # noqa: E402 - 必须先修正 sys.path 再导入

#: 仓库根目录，即 service 的上一级。
REPO_ROOT: Final[Path] = Path(__file__).resolve().parents[2]

#: 契约文件位置：仓库根目录，便于前后端在同一处查看。
OUTPUT_PATH: Final[Path] = REPO_ROOT / "openapi.json"

#: 配置目录位置：仓库根目录下的 config。
CONFIG_DIR: Final[Path] = REPO_ROOT / "config"

#: 输出文件的序列化参数。
#:
#: sort_keys 固定键序、indent 便于 review、ensure_ascii=False 保留中文描述。
#: 三者合起来保证同一份代码在任何机器上都产出逐字节相同的文件，
#: --check 才能用字节比较而不是语义比较。
_JSON_OPTIONS: Final[dict[str, Any]] = {
    "ensure_ascii": False,
    "indent": 2,
    "sort_keys": True,
}


def build_spec(config_dir: Path = CONFIG_DIR) -> dict[str, Any]:
    """构造应用并取其 OpenAPI 文档。

    装配只用配置目录，不碰账本目录：导出契约不需要读写账本，也不会产生任何
    落盘副作用（create_app 只在请求真正解析时才写账本）。

    参数:
        config_dir: 配置目录，默认取仓库根下的 config。

    返回:
        OpenAPI 文档字典。
    """

    app = create_app(config_dir=config_dir)
    return app.openapi()


def render(spec: dict[str, Any]) -> str:
    """把 OpenAPI 文档渲染成要写入文件的文本。

    末尾补一个换行符：文本文件以换行结尾是通行约定，缺了它会让
    git diff 显示「最后一行被修改」。
    """

    return json.dumps(spec, **_JSON_OPTIONS) + "\n"


def summarize(spec: dict[str, Any]) -> tuple[list[str], list[str]]:
    """取出契约里的路径清单与 schema 名清单，用于打印与差异比对。

    参数:
        spec: OpenAPI 文档字典。

    返回:
        （路径清单, schema 名清单），两者都按名字排序，保证输出可复现。
    """

    paths = sorted(spec.get("paths", {}))
    schemas = sorted(spec.get("components", {}).get("schemas", {}))
    return paths, schemas


def _diff_lines(label: str, expected: list[str], actual: list[str]) -> list[str]:
    """比较两个名字清单，返回可读的差异行。

    参数:
        label: 差异类别（例如「路径」），用于拼装前缀。
        expected: 当前代码生成的清单。
        actual: 现有契约文件里的清单。

    返回:
        差异描述行；无差异时返回空列表。
    """

    expected_set, actual_set = set(expected), set(actual)
    missing = sorted(expected_set - actual_set)
    stale = sorted(actual_set - expected_set)
    lines: list[str] = []
    if missing:
        lines.append(f"  契约文件缺少{label}（代码有、文件没有）：{'、'.join(missing)}")
    if stale:
        lines.append(f"  契约文件多余{label}（文件有、代码没有）：{'、'.join(stale)}")
    return lines


def check(output_path: Path = OUTPUT_PATH, config_dir: Path = CONFIG_DIR) -> int:
    """比对现有契约文件与当前代码生成的契约。

    参数:
        output_path: 现有契约文件路径。
        config_dir: 配置目录。

    返回:
        退出码：0 表示一致；1 表示不一致或文件缺失/损坏。
    """

    if not output_path.is_file():
        print(f"契约文件不存在：{output_path}")
        print(f"请先运行 python scripts/export_openapi.py 生成，函数入口见 {__file__}")
        return 1

    expected_text = render(build_spec(config_dir))
    actual_text = output_path.read_text(encoding="utf-8")
    if expected_text == actual_text:
        print(f"契约一致：{output_path}")
        return 0

    print(f"契约漂移：{output_path} 与当前代码生成的结果不一致。")
    try:
        expected_spec = json.loads(expected_text)
        actual_spec = json.loads(actual_text)
    except json.JSONDecodeError as exc:
        print(f"  契约文件不是合法 JSON（{exc}），无法给出结构化差异摘要")
        return 1

    expected_paths, expected_schemas = summarize(expected_spec)
    actual_paths, actual_schemas = summarize(actual_spec)
    lines = [
        *_diff_lines("路径", expected_paths, actual_paths),
        *_diff_lines("schema", expected_schemas, actual_schemas),
    ]
    if lines:
        print("差异摘要：")
        for line in lines:
            print(line)
    else:
        print(
            "  路径与 schema 清单一致，差异在接口内部结构（字段、必填性或描述文本）。"
        )
    print("修正方式：确认改动符合预期后运行 python scripts/export_openapi.py 重新生成。")
    return 1


def main(argv: list[str] | None = None) -> int:
    """命令行入口。

    参数:
        argv: 参数列表；None 表示取 sys.argv[1:]，便于测试直接传参。

    返回:
        退出码：0 成功或一致；1 漂移、文件缺失或生成失败。
    """

    parser = argparse.ArgumentParser(
        prog="export_openapi.py",
        description="导出 CEP 平台 OpenAPI 契约；--check 只比对不写文件。",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="只比对现有契约文件，不一致则以退出码 1 结束（CI 用）",
    )
    args = parser.parse_args(argv)

    if args.check:
        return check()

    spec = build_spec()
    text = render(spec)
    OUTPUT_PATH.write_text(text, encoding="utf-8")

    paths, schemas = summarize(spec)
    print(f"路径数：{len(paths)}")
    print(f"schema 数：{len(schemas)}")
    print(f"输出路径：{OUTPUT_PATH}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
