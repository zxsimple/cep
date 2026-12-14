"""
本地场景解析（scene）：把「用意图规则判定场景」这件事从宿主适配器下沉进 SDK。

【为什么场景解析要放在 SDK 里】
改造前每轮把任务文本发给 CEP 的 /v1/context/resolve，由服务端跑优先级链。这条链路
有两个实测缺陷：
① 多轮对话第三轮 SCENE_UNRESOLVED：「那改善建议呢，按 SOP 该怎么做」不含任何关键
词，服务端 Fail Closed。可在人看来它仍属同一场景，只是没提业务名词。
② 口径只能靠每轮任务文本命中指标名来倒推，第二轮 definition_version 静默丢失。
因此规则随 Profile 下发到本地，判据固定为「命中即采用、零命中沿用上一次」。

【为什么状态必须外置】
最早的实现是一个内部持有「按会话记上一次场景」的解析器。带状态的东西没法进契约用例，
也没法跨语言比对：同一个输入在不同的调用序下得到不同结论。现在拆成两层：
  - 本文件只提供纯函数，上一次场景由 last_scene 入参传入，函数只算不记；
  - 适配器自己保留那份会话记忆（一个字典，几行代码），每次把 last_scene 取出来传进来、
    把结果里的 scene 存回去。
这样同一份输入在 Python、TS 与任何第三个实现里都必然得到同一个结论。

【为什么匹配口径是子串包含而不是分词】
关键词与实体都是中文词，中文之间没有词边界；用正则或分词只会引入不可复现的差异。
子串包含在审计时能对着原文逐字核对，这是这套规则唯一需要的性质。

【输出键名为什么是驼峰】
归一化规则、候选与解析结果都要参与跨语言差分，两侧的规范化 JSON 必须逐字节相同。
键名以 TS 侧为准（ruleId、resolvedBy），Python 内部一律用驼峰字典，不做蛇形转换。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import math

from .errors import CepSdkError, is_plain_object

# 任务文本在错误信息里的最大长度（按 Unicode 码点计），避免把整段长文贴进日志。
TASK_EXCERPT_CHARS = 40

# 错误码：与服务端的 SCENE_UNRESOLVED 对齐，调用方按错误码分支时不区分「服务端拒绝」
# 与「本地拒绝」，两者的处置都是回问用户。
SCENE_UNRESOLVED_CODE = 'SCENE_UNRESOLVED'


class SceneUnresolvedError(CepSdkError):
    """本地未能解析出场景（零命中、无记忆、无默认场景）。"""

    def __init__(self, task, available_scenes=None):
        scenes = list(available_scenes) if isinstance(available_scenes, list) else []
        hint = (
            '当前 Profile 没有声明任何意图规则，因此没有可选场景。'
            if len(scenes) == 0
            else '可选场景：' + '、'.join(scenes) + '。'
        )
        super().__init__(
            '本地场景解析失败：任务「' + _excerpt_task(task) + '」没有命中任何意图规则的关键词或实体，'
            '且本会话还没有成功解析过的场景。'
            + hint
            + '请在任务里带上场景关键词，或在配置里用 sceneHint 显式指定场景。',
            # 场景解析失败必须停：用错场景继续作答比直接回问用户贵得多。
            {'code': SCENE_UNRESOLVED_CODE, 'allowContinue': False},
        )
        self.name = 'SceneUnresolvedError'
        self.available_scenes = scenes
        self.task = task

    @property
    def availableScenes(self):
        """驼峰别名：与 TS 侧字段名一致，跨语言比对时读同一个名字。"""
        return self.available_scenes


def _excerpt_task(task):
    """
    截断任务文本用于提示：错误信息不得原样贴上整段长文。

    长度按 Unicode 码点计（Python 的切片本来就是码点），与 TS 侧的 Array.from 一致。
    若按 UTF-16 码元切，含 emoji 的任务在两种语言里会截出不同的前缀，
    「两侧错误文案逐字节相同」这条契约就断了。
    """
    text = task.strip() if isinstance(task, str) else ''
    if text == '':
        return '（空任务）'
    if len(text) <= TASK_EXCERPT_CHARS:
        return text
    return text[:TASK_EXCERPT_CHARS] + '…'


def _normalize_word_list(value):
    """归一化一个词表：只留字符串，裁掉两侧空白，丢掉空串。"""
    if not isinstance(value, list):
        return []
    words = []
    for item in value:
        if not isinstance(item, str):
            continue
        word = item.strip()
        if word != '':
            words.append(word)
    return words


def _is_finite_score(value):
    """
    判断一个值是不是有限数。

    布尔不是数字：TS 的 Number.isFinite(true) 为假，而 Python 的 bool 是 int 的子类，
    math.isfinite(True) 为真。不显式排除就会在 score 为 true 时两侧算出差值。
    """
    if isinstance(value, bool):
        return False
    if not isinstance(value, (int, float)):
        return False
    return math.isfinite(value)


def normalize_intent_rules(rules):
    """
    归一化意图规则：丢掉形态不合法、无法参与匹配的条目。

    不抛错是刻意的：规则是配置资产，坏一条不该让整个场景不可用；但也不能静默——调用方
    会拿到 skipped 计数，知道某条规则被跳过。

    参数:
      rules: Profile 下发的规则数组。

    返回:
      {'rules': 可用规则列表, 'skipped': 被跳过的条数}。
    """
    if not isinstance(rules, list):
        return {'rules': [], 'skipped': 0}
    accepted = []
    skipped = 0
    for rule in rules:
        if not is_plain_object(rule):
            skipped += 1
            continue
        raw_profile = rule.get('profile')
        profile = raw_profile.strip() if isinstance(raw_profile, str) else ''
        if profile == '':
            skipped += 1
            continue
        keywords = _normalize_word_list(rule.get('keywords'))
        entities = _normalize_word_list(rule.get('entities'))
        if len(keywords) == 0 and len(entities) == 0:
            skipped += 1
            continue
        raw_rule_id = rule.get('rule_id')
        # rule_id 缺失或为空串时回落成 profile 名：场景名本身就是最稳的兜底标识。
        rule_id = raw_rule_id if isinstance(raw_rule_id, str) and raw_rule_id != '' else profile
        score = rule.get('score')
        accepted.append({
            'ruleId': rule_id,
            'profile': profile,
            'keywords': keywords,
            'entities': entities,
            'score': score if _is_finite_score(score) else 0,
        })
    return {'rules': accepted, 'skipped': skipped}


def _compare_candidate(a, b):
    """
    比较两个候选，返回正数表示 a 更优。

    排序键依次为：命中总数、关键词命中数、规则声明的 score、声明顺序。用声明顺序兜底
    是为了确定性：两条规则得分完全相同时，每次都必须给出同一个结论，否则同一个会话里
    同一句话可能落到不同场景。
    """
    if a['hits'] != b['hits']:
        return a['hits'] - b['hits']
    if len(a['keywords']) != len(b['keywords']):
        return len(a['keywords']) - len(b['keywords'])
    if a['score'] != b['score']:
        return a['score'] - b['score']
    # 完全同分时取声明更早的那条：顺序是配置里写死的，因此仍然确定。
    # b.order - a.order 为正表示 a 的 order 更小（声明更早），即 a 更优。
    return b['order'] - a['order']


def _match_normalized(task, rules):
    """在已归一化的规则上做一次纯匹配（不再归一化，供 resolve_scene 复用）。"""
    text = task if isinstance(task, str) else ''
    if text.strip() == '' or len(rules) == 0:
        return None
    best = None
    for index, rule in enumerate(rules):
        hit_keywords = [word for word in rule['keywords'] if word in text]
        hit_entities = [word for word in rule['entities'] if word in text]
        total = len(hit_keywords) + len(hit_entities)
        if total == 0:
            continue
        candidate = {
            'scene': rule['profile'],
            'ruleId': rule['ruleId'],
            'score': rule['score'],
            'keywords': hit_keywords,
            'entities': hit_entities,
            'hits': total,
            # order 取归一化后的下标：被跳过的坏规则不占位，两侧实现才对得上。
            'order': index,
        }
        if best is None or _compare_candidate(candidate, best) > 0:
            best = candidate
    return best


def match_intent(task, rules):
    """
    对一段任务文本做一次纯匹配（无状态、无副作用）。

    入参直接收 Profile 下发的规则原文（含 rule_id 与 profile），内部先归一化再匹配：
    调用方不需要先调一次 normalize_intent_rules，少了「忘了归一化」这类错。

    返回:
      命中结果字典；零命中时为 None。
    """
    normalized = normalize_intent_rules(rules)
    return _match_normalized(task, normalized['rules'])


def _available_scenes_of(rules, default_scene):
    """取可选场景清单（去重，保持声明顺序），用于错误提示。"""
    scenes = []
    for rule in rules:
        if rule['profile'] not in scenes:
            scenes.append(rule['profile'])
    if default_scene is not None and default_scene not in scenes:
        scenes.append(default_scene)
    return scenes


def _optional_scene_name(value):
    """归一化一个可省略的场景名：非字符串或全空白一律当作没有。"""
    if not isinstance(value, str):
        return None
    name = value.strip()
    return None if name == '' else name


def resolve_scene(input_value):
    """
    解析场景（纯函数，状态由调用方持有）。

    四种结局（顺序即优先级）：
      1. 命中意图规则：reason 与 resolvedBy 都是 intent_rules；
      2. 未命中但有 last_scene（本会话上一次成功解析的场景）：reason 为 memory；
      3. 未命中、无记忆但有 default_scene（挂载期由配置决定）：reason 为 configured；
      4. 三者都没有：抛 SceneUnresolvedError。

    resolvedBy 与账本的 resolved_by 词表对齐：命中规则是 intent_rules，其余两种在语义上
    属 L2「Agent 默认场景」，不是用户显式选择。

    【适配器的记法】把结果里的 scene 原样存回会话记忆即可，不要只在 reason 为
    configured 时存：现有实现连 configured 分支也会记下来，因此第二轮的 reason 会从
    configured 变成 memory。少记这一次，多轮对话里 reason 的序列就与服务端口径对不上。

    参数:
      input_value: 含 task / rules / lastScene / defaultScene 的字典，后两者可省略。

    返回:
      含 scene、matched、ruleId、keywords、entities、reason、resolvedBy 的字典。

    异常:
      SceneUnresolvedError: 零命中、无记忆、无默认场景时抛出。
    """
    settings = input_value if is_plain_object(input_value) else {}
    normalized = normalize_intent_rules(settings.get('rules'))
    last_scene = _optional_scene_name(settings.get('lastScene'))
    default_scene = _optional_scene_name(settings.get('defaultScene'))
    hit = _match_normalized(settings.get('task'), normalized['rules'])
    if hit is not None:
        return {
            'scene': hit['scene'],
            'matched': True,
            'ruleId': hit['ruleId'],
            'keywords': list(hit['keywords']),
            'entities': list(hit['entities']),
            'reason': 'intent_rules',
            # resolved_by 取值与服务端 ResolvedBy 对齐：命中意图规则就是 intent_rules。
            'resolvedBy': 'intent_rules',
        }
    if last_scene is not None:
        return {
            'scene': last_scene,
            'matched': False,
            'ruleId': None,
            'keywords': [],
            'entities': [],
            'reason': 'memory',
            # 零命中时回落到上一次，语义上等同 L2「Agent 默认场景」，不是用户显式选择。
            'resolvedBy': 'agent_default',
        }
    if default_scene is not None:
        return {
            'scene': default_scene,
            'matched': False,
            'ruleId': None,
            'keywords': [],
            'entities': [],
            'reason': 'configured',
            'resolvedBy': 'agent_default',
        }
    raise SceneUnresolvedError(
        settings.get('task'),
        _available_scenes_of(normalized['rules'], default_scene),
    )


def intent_rules_of(profile):
    """
    从 Profile 里取意图规则原文。

    【为什么这个读取点必须集中在这里】
    场景解析需要一份「规则从哪来」的知识。把这份知识摊在各宿主适配器里，意味着以后每次
    改字段名都要在三个宿主里各找一遍；集中在这一处，适配器对 Profile 的字段认知就只剩
    「渲染用的 turn_template」与这个入口。这是「适配器里不许出现 Profile 字段名」这条
    硬判据的落点。

    返回:
      规则列表；形态不对时为空列表（零规则是合法状态）。
    """
    if not is_plain_object(profile):
        return []
    rules = profile.get('intent_rules')
    # 返回拷贝：调用方排序或改写不应污染 Profile 对象。
    return list(rules) if isinstance(rules, list) else []
