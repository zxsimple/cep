"""
本地账本（ledger）：把一轮的事实写成 CEP 能直接认的 JSONL。

【字段全在 SDK】
字段顺序、预算、hash 算法、ts 的微秒精度（DECISIONS D6）都由 build_ledger_record 决定。
本模块只补两件宿主侧的事：
  1. 宿主自己的决定留在 decisions 里（挂载摘要、轮次统计、运行时标签）；
  2. 落盘位置：按 ts 的日期分目录、按 manifest_id 分文件，由 SDK 的 write_ledger_line 完成。

【这里有一处中间表示没有覆盖的地方，必须点出来】
账本的 tools_supplied 要求带每个工具的 constraints 与 authz（审计要能证明「用的是哪份
口径」），但 MountPlan 只携带工具名与默认参数，这两项在中间表示里没有落点。因此本文件
必须直接读一次 Profile 的 tools——这是本适配器唯一一处出现 Profile 字段名的位置，也是
本轮 S2 发现的唯一覆盖缺口。SDK 若在 MountPlan 里补上 constraintsByTool 之类的字段，
这一行就应该删除。
（对照：runtime-claude 的 runtime.js 同样直接读 profile.tools，说明这是共性缺口而不是
本宿主实现不走心。）

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import cep_sdk_py as sdk

# 运行时标签，写进账本的 decisions.runtime。
RUNTIME_LABEL = 'cep-runtime-agentscope/1.0.0'

# 本宿主的接入摘要里可能出现的通道（由接入计划反推，不由 Profile 读取）。
CHANNEL_MCP = 'mcp'
CHANNEL_SKILL = 'skill'
CHANNEL_CLI = 'cli'


def declared_tools(profile):
    """
    取 Profile 里声明的工具清单，供账本的 tools_supplied 使用。

    这是本适配器唯一直接读 Profile 字段的地方，理由见文件头：中间表示没有携带
    每个工具的 constraints 与 authz。
    """
    if not isinstance(profile, dict):
        return []
    tools = profile.get('tools')
    return tools if isinstance(tools, list) else []


def mount_summary(plan):
    """
    从接入计划反推账本用的挂载摘要。

    返回 {servers, merged_providers, channels}。merged_providers 恒为空：MountPlan 按
    「接入端点」聚合，不再保留 Provider 合并痕迹——这一项是三个宿主里唯一有信息损耗的
    账本字段，如实落空而不是编造。
    """
    servers = plan.get('mcpServers') if isinstance(plan, dict) else None
    channels = []
    if isinstance(servers, dict) and len(servers) > 0:
        channels.append(CHANNEL_MCP)
    if isinstance(plan.get('skills'), list) and len(plan['skills']) > 0:
        channels.append(CHANNEL_SKILL)
    if isinstance(plan.get('cliTools'), list) and len(plan['cliTools']) > 0:
        channels.append(CHANNEL_CLI)
    return {
        'servers': sorted(servers.keys()) if isinstance(servers, dict) else [],
        'merged_providers': [],
        'channels': sorted(channels),
    }


def build_turn_record(options):
    """
    构造一条账本记录。

    参数: options.profile（整体传入）、scene、principal、resolvedBy、plan、
          turns、outcome、error、latency、usage、decisions、conflicts、dropped、
          manifestId、bundleId、nowMs（必填，时间由调用方注入）。
    返回: 可直接落盘与回传的记录对象。
    """
    settings = options if isinstance(options, dict) else {}
    decisions = dict(settings.get('decisions')) if isinstance(settings.get('decisions'), dict) else {}
    plan = settings.get('plan')
    if isinstance(plan, dict):
        decisions['mount'] = mount_summary(plan)
    decisions['runtime'] = RUNTIME_LABEL

    profile = settings.get('profile')
    return sdk.build_ledger_record({
        'profile': profile,
        'scene': settings.get('scene'),
        'principal': settings.get('principal'),
        'resolvedBy': settings.get('resolvedBy') or 'agent_default',
        'tools': declared_tools(profile),
        'turns': settings.get('turns'),
        'runtimeLabel': RUNTIME_LABEL,
        'decisions': decisions,
        'conflicts': settings.get('conflicts'),
        'dropped': settings.get('dropped'),
        'outcome': settings.get('outcome'),
        'error': settings.get('error'),
        'latency': settings.get('latency'),
        'usage': settings.get('usage'),
        'manifestId': settings.get('manifestId'),
        'bundleId': settings.get('bundleId'),
        'nowMs': settings.get('nowMs'),
    })


def write_record(record, root):
    """把一条记录追加到 root 下的 JSONL，返回落盘路径。"""
    return sdk.write_ledger_line(record, {'root': root})
