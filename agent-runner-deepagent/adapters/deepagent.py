"""DeepAgent adapter — 从 agent-runner-deepagent/runner.py 抽出的引擎特有逻辑。

只负责：构造 deepagents agent（ChatOpenAI + LocalShellBackend）、跑 astream_events、
把 LangGraph 事件翻译成 emitter 事件。公共骨架在 runner_core.server.RunnerServer。
"""

from __future__ import annotations

import json
from typing import Any

from deepagents import create_deep_agent
from deepagents.backends import LocalShellBackend
from langchain_openai import ChatOpenAI

from runner_core import EventEmitter, RunnerAdapter, RunnerRuntimeConfig


class DeepAgentAdapter(RunnerAdapter):
    engine = "deepagents-python"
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
            opts.get("systemPrompt", "") or "",
            bool(opts.get("thinking", False)),
        )

    async def build_agent(
        self, conv_id: str, opts: dict[str, Any], rt: RunnerRuntimeConfig
    ) -> Any:
        model = opts.get("model", rt.model)
        system_prompt = opts.get("systemPrompt", "") or None
        thinking = bool(opts.get("thinking", False))

        chat_kwargs: dict[str, Any] = {
            "model": model,
            "api_key": rt.api_key,
            "base_url": rt.openai_base_url,
            "streaming": True,
            "temperature": 0,
        }
        # 思考态：deepseek 走 extra_body
        if thinking:
            chat_kwargs["extra_body"] = {"thinking": {"type": "enabled"}, "reasoning_effort": "high"}
        else:
            chat_kwargs["extra_body"] = {"thinking": {"type": "disabled"}}

        chat_model = ChatOpenAI(**chat_kwargs)
        return create_deep_agent(
            model=chat_model,
            system_prompt=system_prompt,
            # 容器即沙箱：agent 在容器内有完整 shell + 文件访问，root_dir 仅作默认 cwd
            backend=LocalShellBackend(root_dir=rt.workspace),
        )

    async def run_turn(
        self, agent: Any, prompt: str, conv_id: str, emitter: EventEmitter
    ) -> None:
        async for ev in agent.astream_events(
            {"messages": [{"role": "user", "content": prompt}]},
            version="v2",
        ):
            for translated in _translate_event(ev):
                await emitter.emit_raw(translated)

    async def close_agent(self, agent: Any) -> None:
        # langgraph 无显式释放
        return None


def _translate_event(ev: Any) -> list[dict[str, Any]]:
    """LangGraph astream_events v2 事件 → agentdock 协议事件。

    搬自 agent-runner-deepagent/runner.py:_translate_event，行为不改。
    """
    out: list[dict[str, Any]] = []
    name = ev.get("event")
    data = ev.get("data", {})

    if name == "on_chat_model_stream":
        chunk = data.get("chunk")
        if chunk is None:
            return out
        content = getattr(chunk, "content", None)
        if isinstance(content, str) and content:
            out.append({"type": "assistant_chunk", "content": content})
        # additional_kwargs.reasoning_content (deepseek 思考)
        ak = getattr(chunk, "additional_kwargs", {}) or {}
        rc = ak.get("reasoning_content")
        if isinstance(rc, str) and rc:
            out.append({"type": "assistant_thinking_chunk", "content": rc})
    elif name == "on_tool_start":
        tool_name = ev.get("name", "unknown")
        run_id = ev.get("run_id", "")
        tool_input = data.get("input", {})
        # input 可能是 {"input": {actual_args}} 或直接 args
        if isinstance(tool_input, dict) and "input" in tool_input and len(tool_input) == 1:
            tool_input = tool_input["input"]
        out.append(
            {
                "type": "tool_call",
                "name": tool_name,
                "requestId": run_id,
                "arguments": tool_input,
            }
        )
    elif name == "on_tool_end":
        run_id = ev.get("run_id", "")
        output = data.get("output", "")
        result_text = output if isinstance(output, str) else json.dumps(output, ensure_ascii=False, default=str)
        out.append(
            {
                "type": "tool_result",
                "ok": True,
                "result": result_text[:2000],
                "requestId": run_id,
            }
        )

    return out


ADAPTER = DeepAgentAdapter()
