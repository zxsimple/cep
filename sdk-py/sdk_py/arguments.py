"""
工具参数（arguments）：合并场景默认参数、按 inputSchema 过滤成合法入参。

【这两件事为什么必须分开】
  合并解决「没人补必填参数」：场景恒定的口径（本体查询的 domain）必须在调用前补上，
    否则工具在清单里看着可用、实际一个都调不动。
  过滤解决「补多了」：Profile 的 constraints 混了三类键（工具入参、场景级口径清单、
    声明性约束），而 MCP 的 inputSchema 是 additionalProperties 为 false，
    把后两类发过去会被服务端判非法。这是第三方开发者实测卡住的第 4 个坑。
一个函数只做一件事，两个方向都不会被对方的特殊情形污染。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

from .canonical import js_sorted
from .errors import is_plain_object

# 任务占位符：调用期替换成当轮任务全文。
TASK_PLACEHOLDER = '{task}'

# 已知的声明性约束键：只留痕，绝不允许发给 MCP 服务端。
#   measures             场景级口径清单（列表，不是工具参数）
#   require_source_uri   取证要求（给模型的约束，不是入参）
#   valid_from           口径生效日期（声明性元数据）
DECLARATIVE_KEYS = ('require_source_uri', 'valid_from', 'measures')


def merge_default_layers(config, tool):
    """
    只合并两层默认参数，不做任务占位符替换。

    给接入计划用：计划是静态产物，替换需要本轮任务文本，属于调用期；
    因此 plan.toolArguments 里刻意保留字面量占位符。
    """
    merged = {}
    layers = []
    if is_plain_object(config):
        layers.append(config.get('default_arguments'))
    if is_plain_object(tool):
        layers.append(tool.get('argument_defaults'))
    for layer in layers:
        if is_plain_object(layer) is False:
            continue
        for key in layer:
            merged[key] = layer[key]
    return merged


def merge_tool_arguments(tool, call_args, ctx=None):
    """
    合并默认参数并把任务占位符替换成本轮任务文本。

    合并优先级（低到高）：channel_config.default_arguments 小于 tool.argument_defaults
    小于 call_args。本轮参数最高，因为 argument_defaults 是「本场景恒定」的缺省而不是
    强制；argument_defaults 高于 channel 默认，因为 Spec 是业务裁决出来的场景事实。

    占位符规则：
      - 只处理默认参数的字符串值，替换所有出现处；
      - 本轮任务文本为空时保留字面量并往 ctx 的告警数组追加一条告警，绝不替换成空串
        （空串会让检索变成全库扫描，比失败更难发现）；
      - 被本轮参数覆盖的默认值不再替换、也不告警，因为它根本不会发出去；
      - 非字符串值原样保留，不做类型转换。
    """
    source = tool if is_plain_object(tool) else {}
    config = source.get('channel_config') if is_plain_object(source.get('channel_config')) else {}
    calls = call_args if is_plain_object(call_args) else {}
    context = ctx if is_plain_object(ctx) else {}
    warnings = context.get('warnings') if isinstance(context.get('warnings'), list) else None
    task = context.get('task') if isinstance(context.get('task'), str) else ''
    tool_name = source.get('name').strip() if isinstance(source.get('name'), str) else ''

    defaults = merge_default_layers(config, source)
    merged = {}
    for key in defaults:
        value = defaults[key]
        if (key not in calls) and isinstance(value, str) and TASK_PLACEHOLDER in value:
            if task == '':
                if warnings is not None:
                    warnings.append(
                        '工具 ' + tool_name + ' 的默认参数 ' + key +
                        ' 含 {task} 占位符，但本轮没有任务文本可替换，将原样发出。'
                    )
            else:
                value = value.replace(TASK_PLACEHOLDER, task)
        merged[key] = value

    for key in calls:
        merged[key] = calls[key]
    return merged


def filter_arguments(input_schema, constraints):
    """
    按工具 inputSchema 过滤 constraints，剔除不合法的键。

    三分类（这是契约的核心）：
      - 工具入参：measure、definition_version、max_results、domain、query，保留；
      - 场景级口径清单：measures，剔除（只留痕，不是参数）；
      - 声明性约束：require_source_uri、valid_from，剔除（不许发给服务端）。

    规则细节：
      - inputSchema 不是对象、或没有 properties 对象时不做裁剪（没有可比对的声明，
        裁剪等于猜），dropped 为空；
      - 只保留 properties 声明过的键，其余记入 dropped；
      - 值为 None 也保留（可能表示显式置空），只有未声明的键才丢弃；
      - dropped 按字典序升序输出，让两种语言的遍历顺序差异不影响比对；
      - 本函数不补参：必填参数由 merge_tool_arguments 补，补参不是过滤的职责。
    """
    source = constraints if is_plain_object(constraints) else {}
    schema = input_schema if is_plain_object(input_schema) else None
    properties = schema.get('properties') if schema is not None else None
    if is_plain_object(properties) is False:
        properties = None

    args = {}
    dropped = []
    for key in source:
        if properties is not None and key not in properties:
            dropped.append(key)
            continue
        args[key] = source[key]

    return {'args': args, 'dropped': js_sorted(dropped)}


def strip_declarative_keys(constraints):
    """
    在没有 inputSchema 时按已知键名剔除声明性约束。

    【为什么必须有这个兜底】
    主路径是 filter_arguments：有 schema 时按 properties 裁剪更准。但有些宿主拿不到
    schema（例如某些回调里没有 MCP 的 inputSchema）。那种情况下如果完全不过滤，
    measures、valid_from 会被当成入参发给服务端，而 inputSchema 的 additionalProperties
    是 false，每次调用都会因「参数不合法」失败。
    与 filter_arguments 的分工：有 schema 用 filter_arguments（更准，能发现未知键）；
    没有 schema 用本函数（只挡已知的声明性键，其余一律保留）。
    """
    source = constraints if is_plain_object(constraints) else {}
    args = {}
    dropped = []
    for key in source:
        if key in DECLARATIVE_KEYS:
            dropped.append(key)
            continue
        args[key] = source[key]
    return {'args': args, 'dropped': js_sorted(dropped)}


def has_any_key(value):
    """判断对象里是否有至少一个键（供「默认参数非空才登记」这类判断复用）。"""
    return is_plain_object(value) and len(value) > 0
