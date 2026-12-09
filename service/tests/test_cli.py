"""cep.cli 的端到端测试：以子进程方式调用真实命令行入口。

为什么用子进程而不是直接调 main：
    validate 的契约是「退出码加标准输出」这两项进程级行为，只有真的起一个
    子进程才能验证 argparse 解析、打印前缀、汇总行与退出码三者一致；
    直接调用 main 会漏掉 SystemExit 与 stdout 缓冲相关的回归。

解释器选择：
    统一用 sys.executable，保证子进程与当前测试跑在同一个虚拟环境里。
    禁止回落到系统 python3（版本与依赖都不满足）。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

#: 最小合法全局配置：validate 只做字段存在性与固定取值检查。
CONFIG_TEMPLATE: str = """apiVersion: cep/v3
kind: CepConfig
manifest_root: var/manifests
specs_root: config/specs
defaults:
  budget:
    max_input: 12000
    output_reserve: 3000
"""

#: 故意写错 apiVersion 的非法 Spec：会触发 V7，被记为 [fail]。
BROKEN_SPEC_TEMPLATE: str = """apiVersion: cep/v2
kind: ContextSpec
metadata:
  name: broken-scene
  version: 1.0.0
  owner: 时效分析组
  status: published
spec:
  context:
    budget:
      max_input: 12000
      output_reserve: 3000
    sources:
      - provider: metric_platform
        purpose: metric_definitions
        criticality: critical
  rendering:
    turn: [task_context]
    tools: [metric_definitions]
"""


def run_cli(args: list[str], *, service_root: Path) -> subprocess.CompletedProcess[str]:
    """以子进程运行 python -m cep，返回完整执行结果。

    参数:
        args: 子命令及其参数，例如 ["validate", "--config-dir", "/tmp/x"]。
        service_root: 服务根目录，同时作为工作目录与 PYTHONPATH 前缀，
            保证子进程导入的是被测代码而不是别处的同名包。

    返回:
        含 returncode、stdout 与 stderr 的 CompletedProcess。
    """

    env = dict(os.environ)
    existing = env.get("PYTHONPATH")
    env["PYTHONPATH"] = (
        f"{service_root}{os.pathsep}{existing}" if existing else str(service_root)
    )

    return subprocess.run(
        [sys.executable, "-m", "cep", *args],
        cwd=service_root,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


def write_config_tree(config_dir: Path, *, broken: bool = False) -> Path:
    """在指定目录下拼装一份最小配置目录结构。

    参数:
        config_dir: 目标配置目录，会自动创建。
        broken: 为 True 时额外放入一份非法 Spec。

    返回:
        配置目录路径。
    """

    config_dir.mkdir(parents=True, exist_ok=True)
    (config_dir / "cep.config.yaml").write_text(CONFIG_TEMPLATE, encoding="utf-8")

    if broken:
        spec_path = config_dir / "specs" / "broken-scene" / "v1.0.0.yaml"
        spec_path.parent.mkdir(parents=True, exist_ok=True)
        spec_path.write_text(BROKEN_SPEC_TEMPLATE, encoding="utf-8")

    return config_dir


# ---------------------------------------------------------------------------
# 正向：真实配置目录必须通过校验
# ---------------------------------------------------------------------------


def test_validate_real_config_returns_zero(
    config_dir: Path,
    service_root: Path,
) -> None:
    """真实配置目录必须退出码 0，且报告以「校验完成」汇总行收尾。"""

    result = run_cli(["validate", "--config-dir", str(config_dir)], service_root=service_root)

    assert result.returncode == 0, result.stderr
    assert "校验完成" in result.stdout
    assert "[fail]" not in result.stdout
    assert "0 失败" in result.stdout
    # 三份 Provider 夹具必须和 tools、measures、prompts 一样进报告：
    # 8 项原有资产 + tools/measures/prompts + fixtures 三份 = 14 项。
    # 断言写死数字是刻意的：以后新增配置目录若忘了同步进 AUX_ASSET_DIRS，
    # 这条会红，而不是让「validate 全绿但不覆盖新资产」再次静默复发。
    assert "fixtures/metric.yaml" in result.stdout
    assert "fixtures/ontology.yaml" in result.stdout
    assert "fixtures/rag.yaml" in result.stdout
    assert "14 通过" in result.stdout


def test_validate_real_config_reports_spec_file(
    config_dir: Path,
    service_root: Path,
) -> None:
    """报告里必须逐个列出被校验的文件，且全部标记为 [ok]。"""

    result = run_cli(["validate", "--config-dir", str(config_dir)], service_root=service_root)

    assert result.returncode == 0, result.stderr
    assert "[ok]" in result.stdout
    assert "specs/timeliness-analysis/v1.0.0.yaml" in result.stdout
    assert "cep.config.yaml" in result.stdout


def test_validate_verbose_prints_content_hash(
    config_dir: Path,
    service_root: Path,
) -> None:
    """加 --verbose 时每个 Spec 需额外打印 name、version 与 content_hash。"""

    result = run_cli(
        ["validate", "--config-dir", str(config_dir), "--verbose"],
        service_root=service_root,
    )

    assert result.returncode == 0, result.stderr
    assert "timeliness-analysis@1.0.0" in result.stdout
    assert "content_hash=sha256:" in result.stdout


# ---------------------------------------------------------------------------
# 负向：坏 Spec 必须退出码 1 并打 [fail]
# ---------------------------------------------------------------------------


def test_validate_broken_spec_returns_one(
    tmp_path: Path,
    service_root: Path,
) -> None:
    """坏 Spec 目录必须退出码 1，且报告里出现 [fail] 前缀。"""

    config_dir = write_config_tree(tmp_path / "config", broken=True)

    result = run_cli(["validate", "--config-dir", str(config_dir)], service_root=service_root)

    assert result.returncode == 1
    assert "[fail]" in result.stdout
    assert "1 失败" in result.stdout
    assert "校验完成" in result.stdout


def test_validate_broken_spec_reports_reason(
    tmp_path: Path,
    service_root: Path,
) -> None:
    """失败行必须带可定位的原因，而不是只有前缀。"""

    config_dir = write_config_tree(tmp_path / "config", broken=True)

    result = run_cli(["validate", "--config-dir", str(config_dir)], service_root=service_root)

    assert result.returncode == 1
    # validate 会重新装载该文件，错误说明里应出现 apiVersion 相关提示。
    assert "apiVersion" in result.stdout
    # 每个文件一行：坏文件的失败行不得含换行把报告结构打散。
    fail_lines = [
        line for line in result.stdout.splitlines() if line.startswith("  [fail]")
    ]
    assert len(fail_lines) == 1


# ---------------------------------------------------------------------------
# 用法层面：退出码 2 与 explain 子命令
# ---------------------------------------------------------------------------


def test_no_subcommand_returns_two(service_root: Path) -> None:
    """未指定子命令属于用法错误，退出码必须是 2（与 argparse 一致）。"""

    result = run_cli([], service_root=service_root)

    assert result.returncode == 2
    assert "validate" in result.stdout


def test_explain_outputs_json(
    valid_spec_path: Path,
    service_root: Path,
) -> None:
    """explain 的标准输出必须是可直接解析的 JSON，且包含稳定摘要字段。"""

    result = run_cli(["explain", "--spec", str(valid_spec_path)], service_root=service_root)

    assert result.returncode == 0, result.stderr

    payload = json.loads(result.stdout)
    assert set(payload) == {
        "metadata",
        "budget",
        "sources",
        "rendering",
        "content_hash",
    }
    assert payload["metadata"]["name"] == "timeliness-analysis"
    assert payload["content_hash"].startswith("sha256:")
    assert "metric_definitions" in payload["rendering"]["tools"]


# ---------------------------------------------------------------------------
# 交叉引用：单文件合法不等于整套配置自洽
# ---------------------------------------------------------------------------

#: 一个合法 Spec，但引用了未注册的 provider。用于验证 G1 交叉引用检查。
UNREGISTERED_PROVIDER_SPEC: str = """apiVersion: cep/v3
kind: ContextSpec
metadata:
  name: cross-scene
  version: 1.0.0
  owner: 时效分析组
  status: published
spec:
  context:
    budget:
      max_input: 12000
      output_reserve: 3000
    sources:
      - provider: ghost_provider
        purpose: metric_definitions
        criticality: critical
  rendering:
    turn: [task_context]
    tools: [metric_definitions]
"""

#: 一条指向不存在 Profile 且 status 为 active 的解析规则。
ACTIVE_RULE_TEMPLATE: str = """apiVersion: cep/v3
kind: IntentRules
rules:
  - profile: nonexistent-analysis
    status: active
    keywords: [时效]
    entities: []
    priority: 100
"""

#: 一份最小合法 Spec：交叉引用用例需要先有可装载的 Spec 文件，
#: 否则校验会在「目录下没有 Spec」这一步提前失败，测不到规则检查。
VALID_SPEC_TEMPLATE: str = """apiVersion: cep/v3
kind: ContextSpec
metadata:
  name: timeliness-analysis
  version: 1.0.0
  owner: 时效分析组
  status: published
spec:
  context:
    budget:
      max_input: 12000
      output_reserve: 3000
      degrade_order: [optional_memory]
    sources:
      - provider: metric_platform
        purpose: metric_definitions
        criticality: critical
  rendering:
    turn: [task_context]
    tools: [metric_definitions]
"""


def write_valid_spec(config_dir: Path) -> Path:
    """在配置目录下写入一份可装载的合法 Spec，并补上它引用的 Provider 注册。

    两者必须成对出现：交叉引用校验会拒绝「Spec 声明了未注册的 provider」，
    只写其中一半会让用例在错误的地方失败。

    参数:
        config_dir: 目标配置目录。

    返回:
        写入的 Spec 文件路径。
    """

    spec_path = config_dir / "specs" / "timeliness-analysis" / "v1.0.0.yaml"
    spec_path.parent.mkdir(parents=True, exist_ok=True)
    spec_path.write_text(VALID_SPEC_TEMPLATE, encoding="utf-8")

    providers_dir = config_dir / "providers"
    providers_dir.mkdir(parents=True, exist_ok=True)
    (providers_dir / "metric-platform.yaml").write_text(
        "provider_id: metric_platform\ntype: metric\nowner: 测试组\n",
        encoding="utf-8",
    )
    return spec_path


def test_validate_rejects_unregistered_provider(tmp_path: Path, service_root: Path) -> None:
    """Spec 声明的 provider 未注册时必须失败。

    这类配置逐文件都合法，只有把 Spec 与 Provider 注册表对起来看才矛盾。
    放行会让取数阶段静默跳过该来源，上下文缺段却不报错。
    """

    config_dir = write_config_tree(tmp_path / "cfg")
    spec_path = config_dir / "specs" / "cross-scene" / "v1.0.0.yaml"
    spec_path.parent.mkdir(parents=True, exist_ok=True)
    spec_path.write_text(UNREGISTERED_PROVIDER_SPEC, encoding="utf-8")

    result = run_cli(["validate", "--config-dir", str(config_dir)], service_root=service_root)

    assert result.returncode == 1
    assert "ghost_provider" in result.stdout
    assert "未注册" in result.stdout


def test_validate_accepts_registered_provider(tmp_path: Path, service_root: Path) -> None:
    """补上 Provider 注册文件后，同一份 Spec 必须通过。"""

    config_dir = write_config_tree(tmp_path / "cfg")
    spec_path = config_dir / "specs" / "cross-scene" / "v1.0.0.yaml"
    spec_path.parent.mkdir(parents=True, exist_ok=True)
    spec_path.write_text(UNREGISTERED_PROVIDER_SPEC, encoding="utf-8")

    providers_dir = config_dir / "providers"
    providers_dir.mkdir(parents=True, exist_ok=True)
    (providers_dir / "ghost.yaml").write_text(
        "provider_id: ghost_provider\ntype: metric\nowner: 测试组\n",
        encoding="utf-8",
    )

    result = run_cli(["validate", "--config-dir", str(config_dir)], service_root=service_root)

    assert result.returncode == 0, result.stdout
    assert "0 失败" in result.stdout


def test_validate_rejects_active_rule_without_profile(
    tmp_path: Path, service_root: Path
) -> None:
    """status 为 active 的规则指向不存在场景时必须失败。"""

    config_dir = write_config_tree(tmp_path / "cfg")
    write_valid_spec(config_dir)
    rules_dir = config_dir / "rules"
    rules_dir.mkdir(parents=True, exist_ok=True)
    (rules_dir / "intent-rules.yaml").write_text(ACTIVE_RULE_TEMPLATE, encoding="utf-8")

    result = run_cli(["validate", "--config-dir", str(config_dir)], service_root=service_root)

    assert result.returncode == 1
    assert "nonexistent-analysis" in result.stdout
    assert "planned" in result.stdout


def test_validate_exempts_planned_rule(tmp_path: Path, service_root: Path) -> None:
    """status 为 planned 的规则只登记复用方向，不参与命中，必须豁免。"""

    config_dir = write_config_tree(tmp_path / "cfg")
    write_valid_spec(config_dir)
    rules_dir = config_dir / "rules"
    rules_dir.mkdir(parents=True, exist_ok=True)
    (rules_dir / "intent-rules.yaml").write_text(
        ACTIVE_RULE_TEMPLATE.replace("status: active", "status: planned"),
        encoding="utf-8",
    )

    result = run_cli(["validate", "--config-dir", str(config_dir)], service_root=service_root)

    assert result.returncode == 0, result.stdout


# ---------------------------------------------------------------------------
# 目录结构：tools 与 measures 与 prompts 必须做真实结构校验
# ---------------------------------------------------------------------------

#: 一份最小合法的工具目录：单个只读 MCP 工具，用途与最小 Spec 的
#: sources[].purpose 对齐。负向用例用字符串替换制造非法变体。
TOOL_CATALOG_TEMPLATE: str = """apiVersion: cep/v3
kind: ToolCatalog
tools:
  - name: query_metric
    kind: mcp
    purpose: metric_definitions
    description: 查询指标管理平台权威指标定义与数值
    authz:
      scope: metric:read:sc
      readonly: true
"""


def write_tool_catalog(config_dir: Path, text: str = TOOL_CATALOG_TEMPLATE) -> Path:
    """在配置目录下写入工具目录文件，返回该文件路径。

    参数:
        config_dir: 目标配置目录。
        text: 工具目录文件的完整内容，负向用例在此传入非法变体。

    返回:
        写入的 tools/catalog.yaml 路径。
    """

    tools_dir = config_dir / "tools"
    tools_dir.mkdir(parents=True, exist_ok=True)
    catalog_path = tools_dir / "catalog.yaml"
    catalog_path.write_text(text, encoding="utf-8")
    return catalog_path


def test_validate_rejects_illegal_tool_kind(tmp_path: Path, service_root: Path) -> None:
    """工具通道类型非法时必须失败，不能等到装配阶段才报错。

    kind 为 http 的 YAML 语法完全合法，只有走 ToolCatalog 的模型校验才会被拦住。
    这正是 validate 必须先于 pipeline 的缺口：坏配置在 validate 阶段拒绝。
    """

    config_dir = write_config_tree(tmp_path / "cfg")
    write_valid_spec(config_dir)
    write_tool_catalog(config_dir, TOOL_CATALOG_TEMPLATE.replace("kind: mcp", "kind: http"))

    result = run_cli(["validate", "--config-dir", str(config_dir)], service_root=service_root)

    assert result.returncode == 1
    assert "[fail]" in result.stdout
    assert "工具目录结构校验失败" in result.stdout
    assert "kind" in result.stdout


def test_validate_rejects_empty_tool_scope(tmp_path: Path, service_root: Path) -> None:
    """只读工具的 authz.scope 为空时必须失败。

    空 scope 等于没有授权边界：路由阶段会因取不到 scope 而跳过鉴权判断，
    工具退化为免鉴权调用。工具目录装载器在结构层拒绝空字符串，
    交叉引用层再兜住「authz 里干脆没写 scope」的情况。
    """

    config_dir = write_config_tree(tmp_path / "cfg")
    write_valid_spec(config_dir)
    write_tool_catalog(
        config_dir,
        TOOL_CATALOG_TEMPLATE.replace("scope: metric:read:sc", 'scope: ""'),
    )

    result = run_cli(["validate", "--config-dir", str(config_dir)], service_root=service_root)

    assert result.returncode == 1
    assert "[fail]" in result.stdout
    assert "authz.scope" in result.stdout


def test_validate_rejects_unknown_rendering_purpose(
    tmp_path: Path, service_root: Path
) -> None:
    """rendering.tools 声明的用途在工具目录里查不到时必须失败。

    这类缺陷逐文件都合法：Spec 结构没问题，目录结构也没问题，
    只有把两者对起来才矛盾。放行会让组装阶段下发一份取不到该能力的清单。
    """

    config_dir = write_config_tree(tmp_path / "cfg")
    spec_path = write_valid_spec(config_dir)
    write_tool_catalog(config_dir)
    spec_path.write_text(
        VALID_SPEC_TEMPLATE.replace(
            "tools: [metric_definitions]",
            "tools: [metric_definitions, ghost_purpose]",
        ),
        encoding="utf-8",
    )

    result = run_cli(["validate", "--config-dir", str(config_dir)], service_root=service_root)

    assert result.returncode == 1
    assert "[fail]" in result.stdout
    assert "ghost_purpose" in result.stdout
    assert "rendering.tools" in result.stdout


# ---------------------------------------------------------------------------
# Provider 夹具：config/fixtures 必须进 validate，并与 Provider 注册表配对
# ---------------------------------------------------------------------------

#: 一份最小合法的指标夹具。负向用例用字符串替换制造非法变体：
#: 把 version 改成整数，YAML 语法仍然合法，只有条目字段校验能拦住。
FIXTURE_METRIC_TEMPLATE: str = """apiVersion: cep/v3
kind: ProviderFixture
provider_id: metric_platform
entries:
  - measure: 转运时效
    version: v2.3
    valid_from: 2026-11-01
    valid_to: null
    content: 转运时效口径：从发件到签收的全链路时长，统计粒度=票
    source_uri: metric://sf/timeliness/transfer@v2.3
"""


def write_fixture(config_dir: Path, filename: str, text: str) -> Path:
    """在配置目录下写入一份 Provider 夹具，返回该文件路径。

    参数:
        config_dir: 目标配置目录。
        filename: 夹具文件名，例如 metric.yaml。
        text: 夹具完整内容，负向用例在此传入非法变体。

    返回:
        写入的 fixtures/<filename> 路径。
    """

    fixtures_dir = config_dir / "fixtures"
    fixtures_dir.mkdir(parents=True, exist_ok=True)
    fixture_path = fixtures_dir / filename
    fixture_path.write_text(text, encoding="utf-8")
    return fixture_path


def test_validate_rejects_illegal_fixture_entry(
    tmp_path: Path, service_root: Path
) -> None:
    """夹具条目结构非法时必须失败，不能只查 YAML 语法。

    version 写成整数后 YAML 语法完全合法，只有走 ProviderRegistry 的条目
    字段校验才会被拦住。这正是 G3 的缺口：夹具没进 validate 时，报告全绿，
    直到 API 启动装配才暴露；进了 validate 之后，同一处问题必须在配置阶段红。
    """

    config_dir = write_config_tree(tmp_path / "cfg")
    write_valid_spec(config_dir)
    write_fixture(
        config_dir,
        "metric.yaml",
        FIXTURE_METRIC_TEMPLATE.replace("version: v2.3", "version: 23"),
    )

    result = run_cli(["validate", "--config-dir", str(config_dir)], service_root=service_root)

    assert result.returncode == 1
    assert "[fail]" in result.stdout
    # 失败行必须指到具体夹具文件，而不是只给一句「配置有问题」。
    assert "fixtures/metric.yaml" in result.stdout
    assert "[fail] fixtures/metric.yaml" in result.stdout
    assert "夹具结构校验失败" in result.stdout
    assert "version" in result.stdout


def test_validate_rejects_registered_provider_without_fixture(
    tmp_path: Path, service_root: Path
) -> None:
    """Provider 已注册但没有夹具时必须失败。

    这类配置逐文件都合法：注册表文件结构没问题，夹具目录里其他夹具也没问题，
    只有把两者对起来才矛盾。放行会让取数阶段返回空结果，上层把「没有数据源」
    误读成「该来源确实没有数据」——正是注册表说有能力、实际无数据的静默失效。
    """

    config_dir = write_config_tree(tmp_path / "cfg")
    write_valid_spec(config_dir)
    write_fixture(config_dir, "metric.yaml", FIXTURE_METRIC_TEMPLATE)

    # 只在注册表里声明 rag，不给它夹具：providers 有、fixtures 没有。
    providers_dir = config_dir / "providers"
    (providers_dir / "rag.yaml").write_text(
        "provider_id: rag\ntype: rag\nowner: 测试组\n",
        encoding="utf-8",
    )

    result = run_cli(["validate", "--config-dir", str(config_dir)], service_root=service_root)

    assert result.returncode == 1
    assert "[fail]" in result.stdout
    assert "rag" in result.stdout
    assert "没有夹具" in result.stdout


#: 一份最小合法的本体夹具，用于验证配对检查的反向：夹具有、注册表没有。
FIXTURE_ONTOLOGY_TEMPLATE: str = """apiVersion: cep/v3
kind: ProviderFixture
provider_id: ontology
entries:
  - entity: south-china
    content: 华南区域包含广东、广西、海南三省
    source_uri: onto://logistics/sc/region@v1.9#south-china
"""


def test_validate_rejects_fixture_without_registered_provider(
    tmp_path: Path, service_root: Path
) -> None:
    """夹具的 provider_id 未在 config/providers 登记时必须失败。

    配对检查是双向的：只有「注册表有、夹具没有」会被拦，反向漏掉的话，
    这份夹具既无法被 Spec 引用、也不会被路由取数，是一份不会生效的死配置，
    而且它会让 validate 看起来「夹具齐全」。
    """

    config_dir = write_config_tree(tmp_path / "cfg")
    write_valid_spec(config_dir)
    write_fixture(config_dir, "metric.yaml", FIXTURE_METRIC_TEMPLATE)
    write_fixture(config_dir, "ontology.yaml", FIXTURE_ONTOLOGY_TEMPLATE)

    result = run_cli(["validate", "--config-dir", str(config_dir)], service_root=service_root)

    assert result.returncode == 1
    assert "[fail] fixtures/ontology.yaml" in result.stdout
    assert "未在注册表登记" in result.stdout


# ---------------------------------------------------------------------------
# V9：场景级口径必须闭环
# ---------------------------------------------------------------------------


def _config_with_measures(tmp_path: Path, config_dir: Path, *, measure: str, version: str | None) -> Path:
    """复制真实配置，把 Spec 的 context.measures 换成指定取值。

    用真实配置做底而不是拼最小目录：V9 的判据同时依赖度量目录与 Spec 两处，
    任何一处用假数据都可能让用例「碰巧通过」。复制真实配置能保证除被测字段外
    其余全部合法，失败必然来自被测字段。
    """

    import shutil

    target = tmp_path / "cfg"
    shutil.copytree(config_dir, target)

    spec_path = target / "specs" / "timeliness-analysis" / "v1.0.0.yaml"
    text = spec_path.read_text(encoding="utf-8")

    declared = f"      - measure: {measure}\n"
    if version is not None:
        declared += f"        definition_version: {version}\n"

    # 替换已有的 measures 段（真实配置里当前声明的是 转运时效 / v2.3）。
    import re

    text = re.sub(
        r"    measures:\n(?:      .*\n|        .*\n)+",
        "    measures:\n" + declared,
        text,
        count=1,
    )
    spec_path.write_text(text, encoding="utf-8")
    return target


def test_validate_rejects_undeclared_measure(
    tmp_path: Path, config_dir: Path, service_root: Path
) -> None:
    """context.measures 声明了度量目录里没有的指标时必须失败。

    这类错误逐文件校验完全合法（就是个字符串），要到第一次路由才暴露，
    而且表现为「取回空片段」——会被上层误读成「该指标没有数据」。
    配置错必须报成配置错。
    """

    target = _config_with_measures(tmp_path, config_dir, measure="不存在的指标", version="v1.0")

    result = run_cli(["validate", "--config-dir", str(target)], service_root=service_root)

    assert result.returncode == 1
    assert "[fail]" in result.stdout
    assert "context.measures" in result.stdout
    assert "不存在的指标" in result.stdout


def test_validate_rejects_superseded_measure_version(
    tmp_path: Path, config_dir: Path, service_root: Path
) -> None:
    """声明的口径版本不是当前生效版本时必须失败。

    场景级口径是「本轮按哪一版定义算」的唯一依据。指向一个已失效的历史版本，
    等于让所有结论建立在过期定义上，而这在运行期看起来一切正常。
    """

    target = _config_with_measures(tmp_path, config_dir, measure="转运时效", version="v1.0")

    result = run_cli(["validate", "--config-dir", str(target)], service_root=service_root)

    assert result.returncode == 1
    assert "[fail]" in result.stdout
    assert "v1.0" in result.stdout
    assert "当前生效" in result.stdout


def test_validate_accepts_measure_without_version(
    tmp_path: Path, config_dir: Path, service_root: Path
) -> None:
    """省略 definition_version 是合法用法，表示按基准日期取当时生效版本。

    这条是反向探针：若实现把「没写版本」一律当错误，上面两条照样能过，
    但会把一个明确支持的用法判死——省略版本正是历史回放场景需要的。
    """

    target = _config_with_measures(tmp_path, config_dir, measure="转运时效", version=None)

    result = run_cli(["validate", "--config-dir", str(target)], service_root=service_root)

    assert result.returncode == 0, result.stdout
    assert "0 失败" in result.stdout
