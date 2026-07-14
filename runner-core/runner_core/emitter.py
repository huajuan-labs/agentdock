"""EventEmitter — agentdock 协议事件规范出口（= AgentHook 契约的 agentdock 版）。

适配器在 run_turn 里把原生 SDK 事件翻译成 emit_* 调用，
EventEmitter 把它们塞进 asyncio.Queue，由 RunnerServer 的 SSE 循环消费。

这是"引擎做什么"和"平台观察什么"之间的解耦点：token 计量、transcript、
流式转发等横切关注点以后都挂在这里，无需知道是哪个引擎在跑。
"""

from __future__ import annotations

import asyncio
import json
from typing import Any


class EventEmitter:
    """写 agentdock 协议事件到队列。None 哨兵表示本轮结束（done）。"""

    def __init__(self, queue: asyncio.Queue) -> None:
        self.queue = queue
        self._final_emitted = False

    @staticmethod
    def _ev(d: dict[str, Any]) -> dict[str, Any]:
        return d

    async def emit_chunk(self, content: str) -> None:
        if content:
            await self.queue.put(self._ev({"type": "assistant_chunk", "content": content}))

    async def emit_thinking(self, content: str) -> None:
        if content:
            await self.queue.put(
                self._ev({"type": "assistant_thinking_chunk", "content": content})
            )

    async def emit_tool_call(
        self, name: str, request_id: str, arguments: Any
    ) -> None:
        if isinstance(arguments, str):
            try:
                arguments = json.loads(arguments) if arguments.strip() else {}
            except (json.JSONDecodeError, ValueError):
                # 保留原始字符串，避免丢信息
                pass
        await self.queue.put(
            self._ev(
                {
                    "type": "tool_call",
                    "name": name,
                    "requestId": request_id,
                    "arguments": arguments,
                }
            )
        )

    async def emit_tool_result(
        self, ok: bool, result: Any, request_id: str = ""
    ) -> None:
        text = (
            result
            if isinstance(result, str)
            else json.dumps(result, ensure_ascii=False, default=str)
        )
        await self.queue.put(
            self._ev(
                {
                    "type": "tool_result",
                    "ok": ok,
                    "result": text[:2000],
                    "requestId": request_id,
                }
            )
        )

    async def emit_final(self, content: str) -> None:
        if not self._final_emitted:
            self._final_emitted = True
            await self.queue.put(self._ev({"type": "assistant_final", "content": content}))

    async def emit_raw(self, event: dict[str, Any]) -> None:
        """直接投递一个已构造好的 agentdock 协议事件 dict。

        claude-sdk / deepagent adapter 的翻译函数本来就产出事件 dict，
        用这个方法最省事且保持事件形状与旧 runner 完全一致。
        """
        await self.queue.put(self._ev(event))

    async def emit_error(self, message: str) -> None:
        await self.queue.put(self._ev({"type": "error", "message": message}))

    def emit_done(self) -> None:
        """结束本轮 SSE 循环（放 None 哨兵，同步方法）。"""
        self.queue.put_nowait(None)
