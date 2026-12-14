"""
挂载上下文（mount）：一次挂载要准备的东西都在这里，且只有这里。

【四步，没有第五步】
  1. fetch_profile 从 CEP 取一份场景 Profile（带缓存与 ETag，离线回落）；
  2. build_mount_plan 编译成宿主无关的接入计划；
  3. load_skill_bodies 读回 Skill 正文（DECISIONS D1：正文必须进系统提示词）；
  4. 把正文按固定标题追加到计划已经拼好的 systemPrompt 后面。

【为什么这里不出现 Profile 字段名】
第 2 步之后，宿主看到的是 MountPlan：mcpServers、allowedTools、skills、toolArguments、
systemPrompt、warnings。Profile 的段结构与通道配置在编译期就被消费掉了，宿主不该再
认识它们——认识一次，中间表示的「中立」就只是口头承诺。
本文件因此对 Profile 只做整体传递，不读它的任何一个键。

【为什么读正文归宿主】
build_mount_plan 是纯函数，不能读盘；而正文注入又是行为的一部分。SDK 因此单独提供
load_skill_bodies（有 IO，不进契约用例），两个适配器都调它，注入行为由 SDK 统一。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import time

import cep_sdk_py as sdk

from . import paths

# Skill 段标题前缀：正文注入 systemPrompt 时每份 Skill 一段。
SKILL_SECTION_PREFIX = '## 技能：'


def build_context(profile, options=None):
    """
    把 Profile 编译成挂载上下文。

    参数: profile 已校验的 Profile（整体传入，不读字段）。
          options.pathRoots / nodeExecutable / providerEnv / hostSupportsCli /
          includeSectionSource / deniedTools / logger。
    返回: 字典 {profile, plan, systemPrompt, skillBodies, warnings, latency}。
    """
    settings = options if isinstance(options, dict) else {}
    started = time.perf_counter()

    plan_options = {
        'pathRoots': settings.get('pathRoots', paths.ROOT_HINTS),
        'providerEnv': settings.get('providerEnv') if isinstance(settings.get('providerEnv'), dict) else {},
        # 本宿主的 Toolkit 只有 MCP 工具与内建文件工具，没有命令行执行器：
        # 声明不支持，让 SDK 为每个 cli 工具产出一条「本宿主不可见」的告警，
        # 而不是静默丢掉一条能力。
        'hostSupportsCli': settings.get('hostSupportsCli') is True,
    }
    node_executable = settings.get('nodeExecutable')
    if isinstance(node_executable, str) and node_executable != '':
        plan_options['nodeExecutable'] = node_executable
    if isinstance(settings.get('deniedTools'), list):
        plan_options['deniedTools'] = settings['deniedTools']
    if settings.get('includeSectionSource') is True:
        plan_options['includeSectionSource'] = True

    plan = sdk.build_mount_plan(profile, plan_options)
    built_at = time.perf_counter()

    bodies = sdk.load_skill_bodies(plan, {'logger': settings.get('logger')})
    prompt = compose_system_prompt(plan, bodies)
    finished = time.perf_counter()

    warnings = list(plan.get('warnings') or [])
    warnings.extend(bodies.get('warnings') or [])

    return {
        'profile': profile,
        'plan': plan,
        'systemPrompt': prompt,
        'skillBodies': bodies.get('bodies') or [],
        'warnings': warnings,
        'latency': {
            'resolve': 0.0,
            'route': 0.0,
            'build': round((built_at - started) + (finished - built_at), 6),
        },
    }


def compose_system_prompt(plan, bodies):
    """
    计划的 systemPrompt 加上 Skill 段。

    正文为空（文件缺失或只有 frontmatter）时不注入空段：空段会让模型以为技能内容
    丢了，进而用通用能力替代方法论。
    """
    prompt = plan.get('systemPrompt') if isinstance(plan.get('systemPrompt'), str) else ''
    sections = []
    for body in bodies.get('bodies') or []:
        content = body.get('content') if isinstance(body.get('content'), str) else ''
        if content.strip() == '':
            continue
        name = body.get('name') if isinstance(body.get('name'), str) else 'unnamed'
        sections.append(SKILL_SECTION_PREFIX + name + '\n' + content.strip())
    if not sections:
        return prompt
    return prompt.rstrip('\n') + '\n\n' + '\n\n'.join(sections) + '\n'


def fetch_context(options=None):
    """
    取 Profile 并编译上下文（挂载期的唯一步骤）。

    参数: options 见 build_context，另加 cepBaseUrl / scene / principal / scopes /
          cacheDir / etag / fetchImpl / now / logger。
    返回: 同 build_context，另把 resolve 延迟记为取 Profile 的耗时。
    """
    settings = options if isinstance(options, dict) else {}
    started = time.perf_counter()
    profile = sdk.fetch_profile(settings)
    fetch_ms = round(time.perf_counter() - started, 6)

    context = build_context(profile, settings)
    latency = dict(context['latency'])
    latency['resolve'] = fetch_ms
    context['latency'] = latency
    return context
