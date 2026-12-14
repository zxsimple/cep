"""通道执行器（channels）：MCP 与 CLI 两个真实把接入方式跑起来的实现。"""

from .cli import create_cli_channel
from .mcp import (
    DEFAULT_PROTOCOL_VERSION,
    active_connection_count,
    create_mcp_channel,
    parse_evidence_text,
    shutdown_all,
)

__all__ = [
    'create_cli_channel',
    'create_mcp_channel',
    'shutdown_all',
    'active_connection_count',
    'parse_evidence_text',
    'DEFAULT_PROTOCOL_VERSION',
]
