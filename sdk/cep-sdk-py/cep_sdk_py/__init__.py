"""
门面（__init__）：SDK 的公开入口，7 个核心函数、3 个适配器助手加通道执行器。

【为什么有门面】
宿主适配器只应该 import 这一个模块。核心结构的模块划分（提示词、接入计划、参数、
台账、自检）是给维护者看的，不是给适配器看的：适配器依赖的模块越多，越容易被
内部重构撞碎。门面是唯一稳定的名字空间。

【契约七个函数】
  fetch_profile        拉取 Profile（网络与缓存）
  build_mount_plan     编译接入计划（纯函数）
  merge_tool_arguments 合并默认参数并替换任务占位符
  filter_arguments     按 inputSchema 过滤参数
  build_allowlist      从计划里取白名单
  build_ledger_record  构造账本记录
  check_decoupled      解耦自检

【三个适配器助手为什么也在门面里】
  白名单闸门（is_tool_allowed）、默认参数视图（tool_argument_view）、工具结果取文本
  （extract_tool_result_text）是三个宿主各写过一遍、各踩过一次坑的消费逻辑。它们与
  具体宿主无关，因此和核心函数一样必须从门面导出：适配器只 import 这一个模块。

【附加导出为什么存在】
  通道执行器（MCP 与 CLI）是 SDK 的一部分：Profile 下发的是接入方式，必须有人真的
    把子进程拉起来，这件事与宿主无关。
  load_skill_bodies 是 DECISIONS D1 指定的注入辅助：读正文有 IO，不进纯函数。
  canonical_json 与 content_digest 是两个宿主对齐摘要的唯一算法，必须公开，
    否则第三方重写一遍就会漂移。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

from .adapter_helpers import (
    MCP_TOOL_PREFIX,
    extract_tool_result_text,
    is_tool_allowed,
    tool_argument_view,
)
from .arguments import (
    DECLARATIVE_KEYS,
    filter_arguments,
    has_any_key,
    merge_default_layers,
    merge_tool_arguments,
    strip_declarative_keys,
)
from .canonical import canonical_json, content_digest, fingerprint8, sha256_hex
from .channels.cli import (
    create_cli_channel,
    expand_args_template,
    expand_template,
    run_command,
    to_internal_result as to_cli_internal_result,
)
from .channels.mcp import (
    DEFAULT_PROTOCOL_VERSION,
    active_connection_count,
    create_mcp_channel,
    descriptor_from_server,
    directory_of,
    merge_env,
    normalize_server_config,
    parse_evidence_text,
    shutdown_all,
    to_internal_result as to_mcp_internal_result,
)
from .decoupled import DECOUPLED_CHECK_NAMES, check_decoupled
from .errors import (
    ERROR_CODES,
    CepApiError,
    CepSdkError,
    CepUnavailableError,
    ChannelError,
    CliChannelError,
    CliConfigError,
    CliExecutionError,
    CliOutputError,
    McpChannelError,
    McpConfigError,
    McpToolError,
    McpTransportError,
    MountConfigError,
    ProfileSchemaError,
    ProfileUnavailableError,
    classify_cep_error,
    is_cep_api_error,
    is_cep_unavailable_error,
    is_plain_object,
    should_fail_closed,
    status_of,
)
from .ledger import (
    MAX_BATCH_RECORDS,
    OUTCOMES,
    build_ledger_record,
    create_ledger,
    new_ulid,
    post_ledger_batch,
    round3,
    shanghai_iso,
    write_ledger_line,
)
from .mount_planner import (
    DEFAULT_DENIED_TOOLS,
    RECOGNIZED_CHANNELS,
    assign_server_names,
    build_allowlist,
    build_mount_plan,
    endpoint_signature,
    is_mcp_tool_name,
    merge_provider_env,
    normalize_mcp_server,
    resolve_missing_channel,
    resolve_provider_key,
    sanitize_server_name,
)
from .paths import anchor_declared_path, anchor_path, is_absolute_like, join_path, looks_like_path
from .profile_client import (
    PROFILE_CACHE_SCHEMA,
    SUPPORTED_PROFILE_SCHEMA_VERSIONS,
    CepProfile,
    fetch_profile,
    normalize_scene_name,
    profile_cache_path,
    read_cached_profile,
    validate_profile,
    write_cached_profile,
)
from .prompt_builder import (
    NO_TOOLS_TEXT,
    TOOL_SECTION_TITLE,
    build_prompt,
    normalize_stable_sections,
    render_stable_sections,
    render_tool_block,
    render_tool_section,
)
from .scene import (
    SCENE_UNRESOLVED_CODE,
    SceneUnresolvedError,
    intent_rules_of,
    match_intent,
    normalize_intent_rules,
    resolve_scene,
)
from .skill_bodies import load_skill_bodies, parse_frontmatter, strip_frontmatter

__version__ = '0.1.0'

__all__ = [
    'fetch_profile',
    'build_mount_plan',
    'merge_tool_arguments',
    'filter_arguments',
    'strip_declarative_keys',
    'build_allowlist',
    'is_tool_allowed',
    'tool_argument_view',
    'extract_tool_result_text',
    'build_ledger_record',
    'check_decoupled',
    'normalize_intent_rules',
    'match_intent',
    'resolve_scene',
    'intent_rules_of',
    'SceneUnresolvedError',
    'SCENE_UNRESOLVED_CODE',
    'validate_profile',
    'load_skill_bodies',
    'canonical_json',
    'content_digest',
    'fingerprint8',
    'sha256_hex',
    'CepProfile',
    'CepSdkError',
    'MountConfigError',
    'ProfileSchemaError',
    'ProfileUnavailableError',
    'CepApiError',
    'CepUnavailableError',
    'ChannelError',
    'McpChannelError',
    'McpConfigError',
    'McpTransportError',
    'McpToolError',
    'CliChannelError',
    'CliConfigError',
    'CliExecutionError',
    'CliOutputError',
    'ERROR_CODES',
    'is_cep_api_error',
    'is_cep_unavailable_error',
    'should_fail_closed',
    'classify_cep_error',
    'status_of',
    'create_mcp_channel',
    'create_cli_channel',
    'shutdown_all',
    'active_connection_count',
    'parse_evidence_text',
    'DEFAULT_DENIED_TOOLS',
    'RECOGNIZED_CHANNELS',
]
