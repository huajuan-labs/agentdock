"""Claude Agent SDK adapter — 从 agent-runner/runner.py 抽出的引擎特有逻辑。

只负责：构造 ClaudeSDKClient、跑 query/receive_response、把原生流式事件
翻译成 emitter 事件。公共骨架在 runner_core.server。
"""

from __future__ import annotations

import json
import sys
from typing import Any

from claude_agent_sdk import ClaudeAgentOptions, ClaudeSDKClient

from runner_core import EventEmitter, RunnerAdapter, RunnerRuntimeConfig

DEFAULT_TOOLS = ["Read", "Write", "Edit", "Bash", "Glob", "Grep"]


class ClaudeSdkAdapter(RunnerAdapter):
    engine = "claude-agent-sdk"
    capabilities = {
        "streaming": True,
        "thinking": True,
        "tools": True,
        "image_gen": False,
        "max_turns": 30,
    }

    def options_signature(self, opts: dict[str, Any]) -> tuple:
        return (
            opts.get("model", ""),
            opts.get("maxTurns", 0),
            opts.get("systemPrompt", ""),
        )

    async def build_agent(
        self, conv_id: str, opts: dict[str, Any], rt: RunnerRuntimeConfig
    ) -> ClaudeSDKClient:
        allowed_tools = opts.get("allowedTools") or DEFAULT_TOOLS
        options = ClaudeAgentOptions(
            model=opts.get("model") or rt.model,
            cwd=rt.workspace,
            max_turns=opts.get("maxTurns", 30),
            system_prompt=opts.get("systemPrompt", ""),
            permission_mode="bypassPermissions",
            allowed_tools=allowed_tools,
            include_partial_messages=True,
        )
        client = ClaudeSDKClient(options=options)
        await client.connect()
        return client

    async def run_turn(
        self,
        agent: ClaudeSDKClient,
        prompt: str,
        conv_id: str,
        emitter: EventEmitter,
    ) -> None:
        """跑一轮。Claude SDK 的 tool_use 是流式事件：

        content_block_start(content_block={'id':..., 'name':..., 'type':'tool_use'})
        content_block_delta(delta={'partial_json':..., 'type':'input_json_delta'})
        content_block_stop

        工具执行结果以 UserMessage 出现。ResultMessage success 表示 turn 结束。
        """
        await agent.query(prompt)
        current_tool: dict[str, Any] | None = None
        pending_tool_ids: list[str] = []
        final_emitted = False

        def _normalize_args(raw_input: str) -> Any:
            if not raw_input.strip():
                return {}
            try:
                return json.loads(raw_input)
            except Exception:  # noqa: BLE001
                return raw_input

        def _extract_tool_result(msg: Any) -> str:
            # 尝试从 UserMessage 里取出工具结果内容
            for attr in ("content", "data", "result"):
                val = getattr(msg, attr, None)
                if val is None:
                    continue
                if isinstance(val, str):
                    return val[:2000]
                if isinstance(val, list) and val and isinstance(val[0], dict):
                    text = val[0].get("text", "")
                    if isinstance(text, str):
                        return text[:2000]
                return json.dumps(val, ensure_ascii=False, default=str)[:2000]
            return ""

        async for msg in agent.receive_response():
            event = getattr(msg, "event", None)
            if isinstance(event, dict):
                ev_type = event.get("type")
                if ev_type == "content_block_start":
                    block = event.get("content_block", {})
                    if block.get("type") == "tool_use":
                        current_tool = {
                            "id": block.get("id", ""),
                            "name": block.get("name", "unknown"),
                            "input": "",
                        }
                elif ev_type == "content_block_delta":
                    delta = event.get("delta", {})
                    if delta.get("type") == "input_json_delta":
                        if current_tool is not None:
                            current_tool["input"] += delta.get("partial_json", "")
                    elif delta.get("type") == "text_delta":
                        text = delta.get("text", "")
                        if text:
                            await emitter.emit_chunk(text)
                    elif delta.get("type") == "thinking_delta":
                        thinking = delta.get("thinking", "")
                        if thinking:
                            await emitter.emit_thinking(thinking)
                elif ev_type == "content_block_stop":
                    if current_tool is not None:
                        await emitter.emit_tool_call(
                            current_tool["name"],
                            current_tool["id"],
                            _normalize_args(current_tool["input"]),
                        )
                        pending_tool_ids.append(current_tool["id"])
                        current_tool = None
                # message_start / message_stop / message_delta / status 等忽略
                continue

            type_name = type(msg).__name__
            subtype = getattr(msg, "subtype", None)

            if type_name == "UserMessage":
                # UserMessage 在 tool_use 后表示工具执行结果
                if pending_tool_ids:
                    request_id = pending_tool_ids.pop(0)
                    result = _extract_tool_result(msg)
                    await emitter.emit_tool_result(True, result or "", request_id)
                continue

            if subtype == "init":
                data = getattr(msg, "data", {})
                await emitter.emit_raw({
                    "type": "session_init",
                    "sessionId": data.get("session_id", ""),
                    "model": data.get("model", ""),
                })
                continue

            if subtype == "success":
                if not final_emitted:
                    final_emitted = True
                    await emitter.emit_final("")
                continue

            if subtype == "error":
                err = getattr(msg, "result", "Unknown error")
                await emitter.emit_error(err)
                continue

            # status / api_retry 等忽略

        # 兜底：如果流结束还没发 final，补一个
        if not final_emitted:
            await emitter.emit_final("")

    async def close_agent(self, agent: ClaudeSDKClient) -> None:
        try:
            await agent.disconnect()
        except Exception as e:  # noqa: BLE001
            print(f"[claude-sdk] disconnect error: {e}", file=sys.stderr)

    async def interrupt(self, agent: ClaudeSDKClient) -> None:
        try:
            await agent.interrupt()
        except Exception as e:  # noqa: BLE001
            print(f"[claude-sdk] interrupt error: {e}", file=sys.stderr)


ADAPTER = ClaudeSdkAdapter()
