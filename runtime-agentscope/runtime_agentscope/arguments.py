"""
工具入参（arguments）：默认参数与本轮参数的合并在宿主侧的落点。

【为什么要一层中间件，而不是在调用处补一行】
AgentScope 的 Agent 自己解析模型给出的 tool_call 并直接调用工具，适配器拿不到那个
调用点。宿主唯一能改写入参的地方是 ToolMiddlewareBase.on_tool_call——它明确允许
「替换 input_kwargs 后再交给下一层」。因此把合并与过滤做成中间件，直调路径与 Agent
回合路径走同一份逻辑：两条路径各写一遍，迟早一条有默认值、另一条没有，而表现只是
「某个工具偶发取不到数」。

【为什么合并时喂给 SDK 的不是 Profile 里的工具对象】
merge_tool_arguments 的第二层是 tool.argument_defaults。接入计划里的 toolArguments
已经是「channel 默认与 argument_defaults 合并后」的结果，把它当成第二层传入，合并结果
与原对象一致；换掉的收益是适配器不再需要认识 Profile 的工具结构。这是本适配器坚持
不出现 Profile 字段名的关键一步。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

from agentscope.tool import ToolMiddlewareBase

import sdk_py as sdk

from .mcp_mount import split_tool_name


def plan_tool_view(plan, tool_name):
    """
    从接入计划造一个「只带默认参数」的工具视图。

    参数: plan 接入计划；tool_name 工具名（全名或裸名都接受）。
    返回: 字典 {name, argument_defaults}，喂给 merge_tool_arguments。

    【为什么要兼容全名与裸名】
    接入计划的 toolArguments 以 Profile 里的工具名（裸名）为键，而白名单以
    mcp__server__tool（全名）为键。适配器内部两种名字都在用，这里一次收敛，
    免得每个调用点各猜一遍——猜错的表现是「默认参数没生效」，而服务端只会回参数不合法。
    """
    table = plan.get('toolArguments') if isinstance(plan, dict) else None
    bare = split_tool_name(tool_name)[1]
    defaults = {}
    for key in (tool_name, bare):
        if isinstance(key, str) and isinstance(table, dict) and isinstance(table.get(key), dict):
            defaults = table[key]
            break
    return {
        'name': bare if isinstance(bare, str) else tool_name,
        'argument_defaults': defaults,
    }


def merge_arguments(plan, tool_name, call_args, task=''):
    """
    合并本轮参数与场景默认参数。

    返回: (合并后的参数, 告警列表)。告警里会出现「占位符没被替换」这一类必须让人看见
    的情况——静默保留字面量会让检索变成全库扫描。
    """
    warnings = []
    merged = sdk.merge_tool_arguments(
        plan_tool_view(plan, tool_name),
        call_args if isinstance(call_args, dict) else {},
        {'task': task if isinstance(task, str) else '', 'warnings': warnings},
    )
    return merged, warnings


def filter_arguments(tool_schema, merged):
    """
    按工具的 inputSchema 裁掉不是入参的键。

    【为什么必须裁】
    MCP 的 inputSchema 是 additionalProperties 为 false，把 measures、valid_from 这类
    声明性约束当参数发过去，服务端只会回「参数不合法」，而调用方看不出原因。

    返回: (过滤后的参数, 被丢弃的键名列表)。
    """
    result = sdk.filter_arguments(tool_schema, merged)
    return result.get('args') or {}, result.get('dropped') or []


def effective_input_schema(tool_schema, defaults):
    """
    把「场景已经固定的必填项」从 required 里摘掉，得到给模型看的 schema。

    【为什么这不是偷懒】
    AgentScope 的 Agent 在调用工具之前就按 inputSchema 校验入参，校验不过关的直接
    变成 state 为 error 的 tool_result——连中间件都进不去（实测：脚本化模型发空参数，
    拿到的是 Input validation failed ... 'domain' is a required property）。
    也就是说：凡是场景默认参数会补上的必填项，若仍留在 required 里，模型都必须自己
    再填一遍，漏填就整次调用失败，而补参逻辑永远没有机会执行。

    因此呈给模型的 schema 应当是「扣掉已由场景固定项」的那一份。这与事实相符：
    模型的必填项本来就该只剩它真正需要决定的那些。

    参数: tool_schema 工具原始 schema；defaults 场景默认参数（接入计划的 toolArguments）。
    返回: 新的 schema 字典（不改原对象）；没有需要摘掉的键时原样返回。
    """
    if not isinstance(tool_schema, dict):
        return tool_schema
    fixed = defaults if isinstance(defaults, dict) else {}
    required = tool_schema.get('required')
    if not isinstance(required, list) or not fixed:
        return tool_schema
    remaining = [item for item in required if item not in fixed]
    if len(remaining) == len(required):
        return tool_schema
    adjusted = dict(tool_schema)
    adjusted['required'] = remaining
    return adjusted


class ArgumentMiddleware(ToolMiddlewareBase):
    """
    把合并与过滤套在每一次工具调用外面的中间件。

    参数: plan 接入计划；task 本轮任务文本（{task} 占位符的替换值）；
          sink 可选的记录器，接收 {tool, dropped, warnings}，供账本留痕。
    """

    def __init__(self, plan, task='', sink=None):
        self._plan = plan
        self._task = task if isinstance(task, str) else ''
        self._sink = sink

    async def on_tool_call(self, tool, input_kwargs, next_handler):
        merged, warnings = merge_arguments(
            self._plan,
            getattr(tool, 'name', '') or '',
            input_kwargs,
            self._task,
        )
        args, dropped = filter_arguments(getattr(tool, 'input_schema', None), merged)
        if callable(self._sink):
            self._sink({
                'tool': getattr(tool, 'name', '') or '',
                'dropped': dropped,
                'warnings': warnings,
            })
        async for chunk in next_handler(**args):
            yield chunk
