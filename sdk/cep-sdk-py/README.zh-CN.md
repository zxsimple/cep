# cep-sdk-py

[English](README.md) | **中文**

CEP SDK 契约的 Python 实现。同一份输入下，它的输出与 [`cep-sdk-ts`](../cep-sdk-ts/README.zh-CN.md) 相同，而这个「相同」由差分测试强制保证，不是假定。

目录名是 `cep-sdk-py`（分发名），import 名是 `cep_sdk_py`——Python 标识符不能带连字符，这与 `pytorch-lightning` / `pytorch_lightning` 是同一种拆分。

要求 Python 3.10 以上，运行时只依赖 `pyyaml`。

## 把什么变成什么

    Profile（CEP 编译产出）  ->  MountPlan（与宿主无关）

`Profile` 是 CEP 服务从 Spec 编译出来的产物。`MountPlan` 说明「怎么把这份 Profile 挂进你用的那个 Agent 宿主」：要起哪些 MCP 服务、允许哪些工具、注入什么 system prompt、预填哪些参数。

所有宿主相关的判断到此为止。

## 怎么用

不发布到包索引。把包目录加入 `sys.path` 后 import：

```python
import sys
sys.path.insert(0, 'sdk/cep-sdk-py')
import cep_sdk_py as sdk
```

## API

七个核心函数：

| 函数 | 作用 |
| --- | --- |
| `fetch_profile(opts)` | 拉 Profile：ETag 条件请求、磁盘缓存、离线兜底 |
| `build_mount_plan(profile, opts)` | 把 Profile 编译成 MountPlan。纯函数 |
| `merge_tool_arguments(tool, call_args, ctx)` | 合并场景默认参数与本轮参数，替换 `{task}` |
| `filter_arguments(input_schema, constraints)` | 只留工具 schema 接受的键 |
| `build_allowlist(plan)` | 生成工具白名单 |
| `build_ledger_record(input)` | 构造一条账本记录 |
| `check_decoupled(runtime)` | 断言挂载后运行时不再回源 |

三个适配器助手，让每个宿主不必各写一遍：

| 函数 | 作用 |
| --- | --- |
| `is_tool_allowed(plan, name)` | 白名单闸门。全名与裸名都认，默认拒绝 |
| `tool_argument_view(plan, name)` | 把已合并的默认参数包成 `merge_tool_arguments` 要的形状 |
| `extract_tool_result_text(value)` | 从工具返回里取出文本，不管宿主给的是什么形态 |

场景解析：

| 函数 | 作用 |
| --- | --- |
| `normalize_intent_rules(rules)` | 校验并归一化 Profile 下发的规则 |
| `match_intent(task, rules)` | 确定性命中；零命中返回 `None` |
| `resolve_scene(input)` | 命中、沿用上一次、用默认场景三种结局 |
| `intent_rules_of(profile)` | 从 Profile 取出规则 |

通道执行器：

| 函数 | 作用 |
| --- | --- |
| `create_mcp_channel(opts)` | MCP 客户端，支持 stdio 与 HTTP，连接可复用 |
| `create_cli_channel(opts)` | 按模板执行声明过的命令 |

另外导出：`canonical_json`、`content_digest`、`fingerprint8`（摘要函数，与 TypeScript 实现逐字节一致）、账本写入器、以及各类错误类型。

## 最小用法

```python
import cep_sdk_py as sdk

plan = sdk.build_mount_plan(profile, {
    'pathRoots': {'cep': '/srv/cep'},
    'nodeExecutable': '/usr/bin/node',
    'providerEnv': {'CEP_BASE_URL': 'http://127.0.0.1:8010'},
    'hostSupportsCli': False,
})

plan['mcpServers']      # 要起哪些服务
plan['allowedTools']    # 模型可以调哪些工具
plan['systemPrompt']    # 要注入的完整提示词
plan['stableSections']  # 同一份内容的段落形态
plan['warnings']        # 哪些东西不会生效，明说
```

`build_mount_plan` 是纯函数：不读盘、不联网、不读时钟、不读 `os.environ`。所有环境事实从 `opts` 传入。这是它能与 TypeScript 实现逐字节一致的前提。

例外是 `fetch_profile`、未注入 id 的 `build_ledger_record`、以及 `check_decoupled`——它们确实要做事。见 `../spec/API.md` §1.1。

**注意命名分裂**：计划的键保持 camelCase（`mcpServers`、`allowedTools`、`pathRoots`），因为计划是两种实现之间共享的传输格式；只有函数名用 snake_case。把两者搞混，是在语言之间移植适配器时最常见的错误。

## 必须对齐的四处陷阱

这些不是风格选择。任何一处不同，两侧算出的摘要就会不一致：

| 陷阱 | JavaScript | Python 默认 | 必须输出 |
| --- | --- | --- | --- |
| 指数形式 | `1e-7` | `1e-07` | `1e-7` |
| 整数值浮点 | `100` | `100.0` | `100` |
| 负零 | `0` | `-0.0` | `0` |
| 键排序 | UTF-16 码元 | Unicode 码点 | UTF-16 |

排序那条最危险：在 BMP 之外两种顺序完全相反，含 emoji 键的文档在两种语言里会算出不同摘要。`canonical.py` 按 UTF-16 码元排序来对齐。

## 验证

仓库根目录：

    make sdk-py-cases    # 160 条契约用例
    make sdk-py-test     # 119 条单元测试
    make sdk-diff        # 与 cep-sdk-ts 的差分测试

或在本目录：

    python scripts/run_cases.py
    python -m pytest tests
    python scripts/diff_against_ts.py

契约用例全绿只说明本实现符合契约，**不说明两个实现彼此一致**——只有 `diff_against_ts.py` 检验后者，语料覆盖边界值、随机嵌套文档、真实 Profile 的计划、适配器助手与场景解析。

## 本包不做什么

- **不接 LLM。** 它准备上下文与工具，从不调用模型。
- **不产宿主配置。** 它给 MountPlan，不给 Toolkit 或 `options.mcpServers`。翻译计划是适配器的职责。
- **不预取数据。** 它只说有哪些工具、各自带什么约束。业务数据由 Agent 在需要时通过工具取回。

契约见 `../spec/API.md`；不显然的行为背后的裁决见 `../spec/DECISIONS.md`；怎么在其上写适配器见 `../ADAPTER_GUIDE.zh-CN.md`。
