"""
门面（__init__）：本运行时对外的唯一入口，也是对 sdk/cep-sdk-py 的唯一依赖面。

【为什么要有门面】
宿主适配器只应该 import 这一个模块。内部模块的划分（路径、挂载、MCP 接线、入参、
账本、结果形态）是给维护者看的；适配器依赖的模块越多，越容易被内部重构撞碎。

【本包向 sdk/cep-sdk-py 要了什么】
fetch_profile、build_mount_plan、load_skill_bodies、merge_tool_arguments、
filter_arguments、build_ledger_record、write_ledger_line、check_decoupled，
场景解析的纯函数（normalize_intent_rules / match_intent / resolve_scene / intent_rules_of），
以及三个适配器助手：is_tool_allowed（白名单闸门）、tool_argument_view（默认参数视图）、
extract_tool_result_text（工具结果取文本）。这三件事本身是宿主无关的消费逻辑，收在 SDK
里；本包只保留「把它们的结论翻成 AgentScope 的异常与消息结构」这一段。
这张清单之外还出现 SDK 的别的东西，就是宿主逻辑回流的信号——本轮改造要消除的正是这个。

【本包向 AgentScope 要了什么】
MCPClient / StdioMCPConfig / HttpMCPConfig（接入）、Toolkit / Agent（执行）、
PermissionContext / PermissionRule（默认拒绝）、AgentState、ToolMiddlewareBase（改入参）。
恰好是「接入、执行、权限、入参」四件事，与另两个宿主的四件事一一对应。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

from .arguments import (
    ArgumentMiddleware,
    effective_input_schema,
    filter_arguments,
    merge_arguments,
)
from .errors import AgentScopeMountError, ToolNotAllowedError
from .ledger import RUNTIME_LABEL, build_turn_record, declared_tools, mount_summary, write_record
from .mcp_mount import (
    allowed_tools_by_server,
    assert_tool_allowed,
    build_client,
    build_permission_context,
    split_tool_name,
    to_mcp_config,
)
from .mount import SKILL_SECTION_PREFIX, build_context, compose_system_prompt, fetch_context
from .paths import CODE_ROOT, ROOT_HINTS, RUNTIME_ROOT, resolve_home, resolve_node_executable
from .results import extract_evidence, message_tool_results
from .scene_tracker import SceneTracker
from .runtime import OUTCOMES, RESOLVED_BY_AGENT_DEFAULT, AgentScopeRuntime, attach_middleware
from .scripted_model import ScriptedChatModel

__version__ = '0.1.0'

__all__ = [
    'AgentScopeRuntime',
    'AgentScopeMountError',
    'ArgumentMiddleware',
    'OUTCOMES',
    'RUNTIME_LABEL',
    'SKILL_SECTION_PREFIX',
    'ScriptedChatModel',
    'SceneTracker',
    'RESOLVED_BY_AGENT_DEFAULT',
    'ToolNotAllowedError',
    'allowed_tools_by_server',
    'assert_tool_allowed',
    'attach_middleware',
    'build_client',
    'build_context',
    'build_permission_context',
    'build_turn_record',
    'compose_system_prompt',
    'declared_tools',
    'effective_input_schema',
    'extract_evidence',
    'fetch_context',
    'filter_arguments',
    'merge_arguments',
    'message_tool_results',
    'mount_summary',
    'resolve_home',
    'resolve_node_executable',
    'split_tool_name',
    'to_mcp_config',
    'write_record',
    'CODE_ROOT',
    'ROOT_HINTS',
    'RUNTIME_ROOT',
]
