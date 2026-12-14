"""
适配器助手（adapter_helpers）：每个宿主都要做、也都各自写错过一遍的三件事。

【为什么必须收进 SDK】
  1. 白名单闸门：宿主回调给的工具名有时是全名 mcp__server__tool、有时是裸名 tool。
     AgentScope 的 get_tool 要裸名、list_tools 返回全名，这个不对称每个宿主都踩一次。
     判定依据必须是 MountPlan.allowedTools（不是宿主自己的工具清单），且默认拒绝。
  2. 工具入参视图：MountPlan.toolArguments 是按工具名索引的「已合并默认参数表」，而
     merge_tool_arguments 要的是 {name, argument_defaults}。三个适配器各写过一遍包装，
     写错的表现是「默认参数没生效」，服务端只会回「参数不合法」，看不出根因。
  3. 工具结果取文本：DSH 的返回到 {text}，Claude 的 content 是块数组，AgentScope 的
     ToolChunk.content 也是块数组。把块数组当字符串取会得到长度 0——数据明明在，
     代码却认为没有。这个坑三个宿主各踩过一次。

这三件事与宿主无关：它们只消费接入计划与服务端形状。留在适配器里的后果是接第四个
宿主就再写第四遍，而且大概率把 content 数组的坑再踩一次。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

from .canonical import number_text
from .errors import is_plain_object

# MCP 工具名前缀：与 MountPlan.allowedTools 的约定一致。
MCP_TOOL_PREFIX = 'mcp__'

# 哨兵：区分「字段不存在」与「字段存在但值是 None」。
# 取文本时必须分得清——前者要落到下一个候选字段，后者是宿主明确给出的空值。
MISSING = object()

# 三串拒绝原因：逐字契约的一部分（API.md 3.8.1、shared-helpers.json）。
# 与 TS 侧逐字相同，任一侧改文案都会让两侧用例与差分同时红。
REASON_NOT_ALLOWED = (
    '工具 {name} 不在本场景的 Profile 工具清单里（MountPlan.allowedTools 白名单）：'
    '默认拒绝，不得调用。若这是必需的取数能力，应由 CEP 在 Profile 的 tools 里声明并重新下发，'
    '而不是由运行时临时放行。'
)
REASON_DENIED = (
    '工具 {name} 在 deniedTools 显式拒绝清单里：显式拒绝优先于白名单，不得调用。'
    '若确实需要，应由 CEP 在 Profile 的 deniedTools 里去掉它并重新下发，'
    '而不是由运行时临时放行。'
)
REASON_EMPTY_NAME = (
    '工具名为空：无法判定是否在白名单内，按默认拒绝处理。'
    '这是宿主接线的问题（回调没有给出工具名），不是 Profile 的问题：'
    '先修宿主侧的取值来源，再谈放行。'
)


def _trimmed(value):
    """去首尾空白；非字符串一律按空串处理（与 TS 侧同构）。"""
    return value.strip() if isinstance(value, str) else ''


def _bare_name_of(tool_name):
    """
    从工具名里取裸名。

    为什么要从后往前找两个下划线：服务名本身可能含它们——接入端点撞名时 SDK 会给
    服务名追加指纹（例如 a_b 加指纹 cafa3589），于是白名单里会出现四段形式
    mcp__a_b__cafa3589__tool_b。按固定三段切分会把这类工具整条丢掉，而它恰恰是
    「不同端点必须区分」那条规则的产物。裸名永远是最后一个分隔符之后的部分。
    """
    raw = _trimmed(tool_name)
    if raw.startswith(MCP_TOOL_PREFIX) is False:
        return raw
    rest = raw[len(MCP_TOOL_PREFIX):]
    cut = rest.rfind('__')
    if cut <= 0:
        return raw
    bare = rest[cut + 2:]
    if bare == '':
        return raw
    return bare


def _is_full_mcp_name(tool_name):
    """判断是不是可解析的 MCP 全名（能拆出非空 server 与 tool）。"""
    raw = _trimmed(tool_name)
    if raw.startswith(MCP_TOOL_PREFIX) is False:
        return False
    return _bare_name_of(raw) != raw


def _non_empty_strings(value):
    """从数组里取非空字符串条目（deniedTools 与 allowedTools 的公共口径）。"""
    if isinstance(value, (list, tuple)) is False:
        return []
    found = []
    for item in value:
        name = _trimmed(item)
        if name != '':
            found.append(name)
    return found


def is_tool_allowed(plan, tool_name):
    """
    判断某个工具名是否允许调用。

    判定顺序（顺序即优先级）：
      1. 空名：无法判定，按默认拒绝，并在 reason 里指出这是宿主接线问题；
      2. deniedTools：显式拒绝优先于白名单。全名精确命中、裸名同义命中都算命中；
      3. allowedTools：全名要求精确命中（防止把 mcp__b__query 当成 mcp__a__query 放行，
         那会把请求发给错误的 server）；裸名按同义命中（裸名没有 server 信息，只能这样配对）；
      4. 都不在：默认拒绝，并在 reason 里写清下一步该找谁、改什么。

    为什么 reason 必须可操作：只说「不允许」的报错会让宿主侧的人去改适配器——而正确的
    处置是让 CEP 在 Profile 里声明这项能力。责任方写错的报错比没有报错更贵。

    参数: plan 接入计划（读 allowedTools 与 deniedTools）；tool_name 宿主给出的工具名。
    返回: {allowed, reason, bareName}；放行时 reason 为空串。
    """
    raw = _trimmed(tool_name)
    bare_name = _bare_name_of(raw)

    if raw == '':
        return {'allowed': False, 'reason': REASON_EMPTY_NAME, 'bareName': bare_name}

    source = plan if is_plain_object(plan) else {}
    denied = _non_empty_strings(source.get('deniedTools'))
    for entry in denied:
        if entry == raw or entry == bare_name or _bare_name_of(entry) == bare_name:
            return {
                'allowed': False,
                'reason': REASON_DENIED.format(name=raw),
                'bareName': bare_name,
            }

    allowed = _non_empty_strings(source.get('allowedTools'))
    full = _is_full_mcp_name(raw)
    for entry in allowed:
        if entry == raw:
            return {'allowed': True, 'reason': '', 'bareName': bare_name}
        if full is False and _bare_name_of(entry) == raw:
            return {'allowed': True, 'reason': '', 'bareName': bare_name}

    return {
        'allowed': False,
        'reason': REASON_NOT_ALLOWED.format(name=raw),
        'bareName': bare_name,
    }


def tool_argument_view(plan, tool_name):
    """
    从接入计划造一个 merge_tool_arguments 能吃的工具视图。

    接入计划的 toolArguments 已经是「channel_config.default_arguments 与
    tool.argument_defaults 合并后」的结果，把它当成 argument_defaults 一层传入，
    合并结果与直接传 Profile 工具对象一致；换掉的收益是适配器不必再认识 Profile 的
    工具结构。

    全名与裸名都接受：toolArguments 以 Profile 原名（裸名）为键，白名单以全名为键，
    适配器内部两种名字都在用。这里一次收敛，免得每个调用点各猜一遍——猜错的表现是
    「默认参数没生效」，而服务端只会回参数不合法。

    表里没有这个工具时返回空默认参数而不是抛错：默认参数是可选的缺省，不是前提；
    为了一个不存在的缺省让整次调用崩掉，正是「取不到数」的另一种写法。

    参数: plan 接入计划（读 toolArguments）；tool_name 工具名（全名或裸名都接受）。
    返回: {name, argument_defaults}；argument_defaults 是拷贝，改写它不会污染接入计划。
    """
    raw = _trimmed(tool_name)
    bare_name = _bare_name_of(raw)
    table = plan.get('toolArguments') if is_plain_object(plan) else None
    if is_plain_object(table) is False:
        table = {}
    keys = [raw] if (raw == bare_name or raw == '') else [raw, bare_name]

    defaults = None
    for key in keys:
        if key == '':
            continue
        candidate = table.get(key)
        if is_plain_object(candidate) is False:
            continue
        if len(candidate) > 0:
            defaults = candidate
            break
        if defaults is None:
            defaults = candidate

    # 浅拷贝：调用方可能往合并结果里写，但绝不能改到接入计划本体——计划是挂载期产物，
    # 被一次调用改脏之后，后续每一轮都会带上那次调用的临时参数。
    return {
        'name': bare_name,
        'argument_defaults': {} if defaults is None else dict(defaults),
    }


def _read_field(item, name):
    """
    读一个字段，同时接受字典与对象两种形态。

    返回 MISSING 表示字段不存在；与「字段存在但值为 None」区分开，这是取文本时
    「落下一个候选字段」还是「按空值返回」的唯一判据。
    """
    if isinstance(item, dict):
        return item[name] if name in item else MISSING
    return getattr(item, name, MISSING)


def _text_of_block(block):
    """
    取单个块里的文本：只认 type 为 text 且 text 非空的块。

    image、tool_use、thinking 都不是证据正文，混进来会让引用里出现一段 base64
    或一个工具调用描述。
    """
    if _read_field(block, 'type') != 'text':
        return ''
    text = _read_field(block, 'text')
    if isinstance(text, str) and text != '':
        return text
    return ''


def extract_tool_result_text(value):
    """
    从宿主返回里取出真正的文本。

    必须同时认这几种形态（都是实测出现过的）：
      - 字符串：最常见，原样返回（不裁剪空白，证据正文要逐字可引用）；
      - 块数组：Claude 的 tool_result.content、AgentScope 的 ToolChunk.content，
        元素形如 {type: text, text: ...}；只取 type 为 text 的块，按顺序换行拼接；
      - 嵌套对象：DSH 的返回值是 {text}，另一些宿主包一层 {content} 或 {output}；
        依次读 text、content、output；
      - null 与空数组：没有内容，返回空串。

    为什么不能把整个对象序列化成 JSON：那样得到的是转义后的块结构（引号、type 字段），
    不是证据文本；模型引用它会把「块结构」当成来源正文，账本与审计都对不上。

    为什么取不到时返回空串而不是抛错：调用方要能区分「没内容」与「报错」——前者是事实
    （工具确实没返回），后者是故障。把两者合成异常，摘要与账本就只能写成「不知道」。

    参数: value 宿主返回（字符串、块数组、嵌套对象或空值）。
    返回: 取到的文本；没有任何文本时为空串。
    """
    if value is None:
        return ''
    if isinstance(value, str):
        return value

    if isinstance(value, (list, tuple)):
        parts = []
        for item in value:
            if isinstance(item, str):
                if item != '':
                    parts.append(item)
                continue
            text = _text_of_block(item)
            if text != '':
                parts.append(text)
        return '\n'.join(parts)

    # 数字与布尔当作可读文本：它们本身就是值，丢掉会让「返回 0」看起来像「没有返回」。
    # 走 number_text 而不是 str：布尔要渲染成 true / false（与 TS 侧的 String 同口径），
    # 浮点要按 ECMAScript 的 Number::toString 排版，否则两侧同一份返回值会得到两段文本。
    if isinstance(value, bool) or isinstance(value, (int, float)):
        return number_text(value)

    # 其余对象按字段读：字典走键，类实例走属性，两种形态同一个口径。
    text = _read_field(value, 'text')
    if isinstance(text, str):
        return text
    content = _read_field(value, 'content')
    if content is not MISSING:
        return extract_tool_result_text(content)
    output = _read_field(value, 'output')
    if output is not MISSING:
        return extract_tool_result_text(output)
    return ''
