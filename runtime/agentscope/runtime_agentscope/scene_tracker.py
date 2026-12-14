"""
场景解析的会话侧封装（scene-tracker）。

【它解决的两个实测缺陷】
改造前本宿主从配置里拿固定场景，多轮对话丢场景的缺陷原样存在：每轮把任务文本交给
服务端解析，第三轮「那改善建议呢，按 SOP 该怎么做」不含任何关键词就被 Fail Closed；
口径也只能靠任务文本命中指标名来倒推，第二轮 definition_version 静默丢失。
判据因此固定为「命中即采用、零命中沿用上一次」。

【为什么这里只有记忆，没有判定】
归一化、纯匹配、择优顺序、四种结局与错误文案都在 cep_sdk_py 的 scene 模块里：三个宿主
共用同一份实现，才能进契约用例、才能跨语言逐字节比对。本文件只做两件事：
  ① 会话记忆：一个变量记「本会话上一次成功解析的场景」（一个运行时就是一个会话）；
  ② 日志：把被跳过的坏规则、零命中回落、配置兜底翻译成人能看的告警。
带状态的解析器进不了契约用例——同一份输入换个调用顺序就得到不同结论，因此「算」与
「记」必须分开：SDK 只算，谁持有会话谁记账。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import cep_sdk_py as sdk


def _warn(logger, text):
    """统一的告警出口：没有 logger 时保持静默，不擅自写标准输出。"""
    if isinstance(logger, dict):
        emit = logger.get('warn')
    else:
        emit = getattr(logger, 'warn', None)
    if callable(emit):
        emit(text)


def _info(logger, text):
    """统一的日志出口（与 _warn 同一套，避免宿主日志门面形态不一致时静默丢日志）。"""
    if isinstance(logger, dict):
        emit = logger.get('info')
    else:
        emit = getattr(logger, 'info', None)
    if callable(emit):
        emit(text)


class SceneTracker:
    """
    带会话记忆的场景解析封装。

    参数: rules Profile 下发的规则原文（原样传入，归一化在 SDK 里做）；
          default_scene 挂载期由配置决定的场景名，零命中且无记忆时的兜底；
          logger 日志门面（对象或字典，需有 info / warn），可省略。
    """

    def __init__(self, rules=None, default_scene=None, logger=None):
        self._rules = list(rules) if isinstance(rules, list) else []
        self._default_scene = (
            default_scene.strip() if isinstance(default_scene, str) else None
        ) or None
        self._logger = logger
        # 归一化只用来数「被跳过的坏规则」：坏一条不该让整个场景不可用，但也不能静默。
        normalized = sdk.normalize_intent_rules(self._rules)
        if normalized['skipped'] > 0:
            _warn(
                self._logger,
                'Profile 的意图规则里有 ' + str(normalized['skipped'])
                + ' 条形态不合法（缺 profile、或缺 keywords 与 entities），已跳过。',
            )
        # 本会话上一次成功解析出的场景。
        self._last_scene = None

    @property
    def last_scene(self):
        """本会话上一次成功解析的场景；从未解析过时为 None。"""
        return self._last_scene

    def resolve(self, task=''):
        """
        解析本轮场景，并把结果记成本会话的上一次场景。

        参数: task 本轮任务原文。
        返回: 含 scene、matched、ruleId、keywords、entities、reason、resolvedBy 的字典。
        异常: sdk.SceneUnresolvedError（零命中、无记忆、无默认场景时）。
        """
        result = sdk.resolve_scene({
            'task': task,
            'rules': self._rules,
            'lastScene': self._last_scene,
            'defaultScene': self._default_scene,
        })
        # 无条件写回：沿用与配置兜底两种分支也要记，否则下一轮的 reason 会退化。
        self._last_scene = result['scene']
        if result['reason'] == 'memory':
            _info(
                self._logger,
                '任务未命中任何意图规则，沿用上一次成功解析的场景：' + result['scene'],
            )
        elif result['reason'] == 'configured':
            _info(
                self._logger,
                '任务未命中任何意图规则且无记忆，采用配置场景：' + result['scene'],
            )
        return result
