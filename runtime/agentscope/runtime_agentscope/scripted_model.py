"""
脚本化模型（scripted-model）：一个不是 LLM 的 ChatModelBase 实现。

【为什么需要它】
本轮要证明的是链路，不是模型能力：Profile 取到了、接入计划算对了、MCP 接上了、
工具真被调用了、结果里的 source_uri 真回到了对话里。这些与「用哪个模型」无关，而
真实模型需要凭据。用一个按剧本走的模型把整轮跑完，比只验证「工具注册成功」多证明
三件事：Agent 真的发出 tool_call、工具结果真的进入下一轮上下文、证据真的能被读到。

【它是测试替身，不是能力声明】
它不推理、不泛化，只会把预设的一次工具调用发出去，然后把工具结果里的证据地址复述
出来。任何把它当成运行时的一部分来用的做法都是误用。

【为什么必须挂 formatter】
AgentScope 2.0.13 的 Agent 在 prepend 阶段读 self.model.formatter.supported_input_media_types。
自建模型若不挂 formatter，第一条消息就会抛 AttributeError。这是文档里看不到的接线事实，
在这里显式记一笔。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import json

from agentscope.credential import CredentialBase
from agentscope.formatter import OpenAIChatFormatter
from agentscope.message import TextBlock, ToolCallBlock
from agentscope.model import ChatModelBase, ChatResponse

from . import results


class ScriptedChatModel(ChatModelBase):
    """
    按剧本回答的模型。

    参数: tool_name 第一轮要调用的工具全名（为 None 时直接给最终回答）；
          tool_args 该次调用的入参；final_prefix 最终回答的前缀。
    """

    def __init__(self, tool_name=None, tool_args=None, final_prefix='已完成取数。'):
        super().__init__(
            credential=CredentialBase(),
            model='scripted-no-llm',
            parameters=ChatModelBase.Parameters(),
            stream=False,
        )
        self.formatter = OpenAIChatFormatter()
        self.tool_name = tool_name
        self.tool_args = tool_args if isinstance(tool_args, dict) else {}
        self.final_prefix = final_prefix
        self.calls = 0
        self.final_text = ''
        self.evidence = []

    async def __call__(self, messages, tools=None, tool_choice=None, **kwargs):
        """按轮次产出：第一轮发工具调用，之后发最终回答。"""
        self.calls += 1
        offered = [item.get('function', {}).get('name') for item in (tools or [])]
        if self.calls == 1 and self.tool_name is not None:
            if self.tool_name not in offered:
                # 剧本里的工具没出现在工具表里，说明白名单与注册对不上——这是要暴露的
                # 事实，不能悄悄改成一次普通回答。
                raise RuntimeError(
                    '脚本要求调用 ' + self.tool_name + '，但本轮的可用工具是 '
                    + json.dumps(offered, ensure_ascii=False) + '：白名单与工具注册不一致。'
                )
            return ChatResponse(content=[ToolCallBlock(
                id='scripted-call-1',
                name=self.tool_name,
                input=json.dumps(self.tool_args, ensure_ascii=False),
            )], is_last=True)

        found = []
        for message in messages:
            found.extend(results.message_tool_results(message))
        texts = [item['text'] for item in found if item['text'] != '']
        blob = '\n'.join(texts)
        self.evidence = results.extract_evidence(blob)
        if self.evidence:
            tail = '证据：' + '；'.join(self.evidence)
        else:
            tail = '本轮工具结果里没有 source_uri，按未取证处理。'
        self.final_text = self.final_prefix + tail
        return ChatResponse(content=[TextBlock(text=self.final_text)], is_last=True)
