"""RunnerAdapter — 每个引擎唯一要实现的契约。

加一个新核心 = 实现这个 ABC 的一个子类，~80 行：
  - build_agent: 从配置构造 agent（ClaudeSDKClient / deepagents agent / Nanobot）
  - run_turn:    跑一轮，把原生事件翻译成 emitter.emit_*
  - close_agent: 释放 agent
  - options_signature: 参与 agent 实例复用判断的不可变签名
  - capabilities: 能力声明（streaming/thinking/tools/...），经 /health 上浮

公共的 aiohttp 骨架、SSE、缓存、idle 清理、switch-workspace 全在 RunnerServer。
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Any, TypedDict

from .config import RunnerRuntimeConfig
from .emitter import EventEmitter


class AdapterCapabilities(TypedDict, total=False):
    streaming: bool
    thinking: bool
    tools: bool
    image_gen: bool
    max_turns: int


class RunnerAdapter(ABC):
    """引擎适配器抽象基类。"""

    engine: str  # "claude-sdk" | "deepagent" | "nanobot" | ...
    capabilities: AdapterCapabilities

    @abstractmethod
    def options_signature(self, opts: dict[str, Any]) -> tuple:
        """返回参与 agent 实例复用判断的不可变签名。opts 变了就重建 agent。

        例如 claude-sdk: (model, max_turns, system_prompt)
        例如 nanobot:    (model, api_key, base_url, openai_base_url)
        """

    @abstractmethod
    async def build_agent(
        self, conv_id: str, opts: dict[str, Any], rt: RunnerRuntimeConfig
    ) -> Any:
        """构造（或复用）agent 实例。调用方已持有 per-conv 锁。"""

    @abstractmethod
    async def run_turn(
        self,
        agent: Any,
        prompt: str,
        conv_id: str,
        emitter: EventEmitter,
    ) -> None:
        """跑一轮对话。把原生事件翻译成 emitter.emit_*。
        异常由 RunnerServer 捕获（会标记 agent 损坏并 close）。
        正常结束时由 RunnerServer 调 emitter.emit_done()，这里不要自己调。
        """

    @abstractmethod
    async def close_agent(self, agent: Any) -> None:
        """释放 agent（disconnect / aclose / 空操作）。任何错误吞掉。"""

    async def on_switch_workspace(self, rt: RunnerRuntimeConfig) -> None:
        """workspace 切换后的引擎特有清理（默认空）。nanobot 可 override 清 config 缓存。"""
        return None

    async def interrupt(self, agent: Any) -> None:
        """客户端断连时打断正在执行的 agent（默认空）。claude-sdk override 调 client.interrupt()。"""
        return None

    def health_extra(self) -> dict[str, Any]:
        """/health 里引擎特有字段（默认空）。"""
        return {}
