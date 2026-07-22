"""Hermes Agent adapter — 通过 hermes-agent 的 AIAgent 类在容器内执行。

与 deepagent/nanobot 同构：容器即沙箱，工具执行落在 agentdock 的 per-user
workspace（rt.workspace）。AIAgent 实例化时不启 messaging gateway / cron
（库模式），用 enabled_toolsets 白名单对接 agentdock 的 allowedTools，
skip_memory=True 让 Hermes 不自持久化（agentdock SQLite 已管对话历史）。

Hermes 的 run_conversation 是同步阻塞的（同步 LLM + 同步工具执行），而
RunnerAdapter.run_turn 是 async。这里用 asyncio.to_thread 把 run_conversation
丢到线程池，通过 stream_delta_callback / tool_progress_callback 把事件
跨线程塞进 emitter 的 asyncio.Queue（loop.call_soon_threadsafe + run_coroutine_threadsafe）。
"""

from __future__ import annotations

import asyncio
import json
import uuid
from typing import Any

from runner_core import EventEmitter, RunnerAdapter, RunnerRuntimeConfig


def _import_aiagent():
    """延迟导入 AIAgent。

    实测 PyPI 装的 hermes-agent 0.18.x 入口是 run_agent（包名与项目名不一致）。
    主路径用 run_agent，hermes_agent 作为版本兼容兜底。
    """
    try:
        from run_agent import AIAgent  # type: ignore
    except Exception:  # noqa: BLE001
        try:
            from hermes_agent import AIAgent  # type: ignore
        except Exception as e:  # noqa: BLE001
            raise RuntimeError(
                "hermes-agent 未安装或入口变更：pip install hermes-agent，"
                "预期 from run_agent import AIAgent"
            ) from e
    return AIAgent


# agentdock allowedTools → Hermes toolset 名映射。
# Hermes 的 enabled_toolsets 是 toolset 粒度（filesystem/shell/web_search/...），
# 不是单个工具。agentdock 侧允许 Read/Write/Edit/Bash/Glob/Grep → 启文件系统+shell。
_ALLOWED_TO_TOOLSETS = {
    "Read": "filesystem",
    "Write": "filesystem",
    "Edit": "filesystem",
    "Glob": "filesystem",
    "Grep": "filesystem",
    "Bash": "shell",
}


def _resolve_toolsets(allowed_tools: list[str]) -> list[str]:
    """把 agentdock allowedTools 去重映射成 Hermes toolset 白名单。

    空列表 → 不传 enabled_toolsets（用 Hermes 默认）。
    """
    if not allowed_tools:
        return []
    seen: list[str] = []
    for t in allowed_tools:
        ts = _ALLOWED_TO_TOOLSETS.get(t)
        if ts and ts not in seen:
            seen.append(ts)
    return seen


class HermesAdapter(RunnerAdapter):
    engine = "hermes"
    capabilities = {
        "streaming": True,
        "thinking": True,
        "tools": True,
        "image_gen": False,
        "max_turns": 30,
    }

    def options_signature(self, opts: dict[str, Any]) -> tuple:
        # model/systemPrompt/thinking 变了就重建 agent
        return (
            opts.get("model", ""),
            opts.get("systemPrompt", "") or "",
            bool(opts.get("thinking", False)),
        )

    async def build_agent(
        self, conv_id: str, opts: dict[str, Any], rt: RunnerRuntimeConfig
    ) -> Any:
        AIAgent = _import_aiagent()

        model = opts.get("model") or rt.model
        system_prompt = opts.get("systemPrompt", "") or None
        thinking = bool(opts.get("thinking", False))
        allowed_tools = opts.get("allowedTools") or rt.allowed_tools

        # provider="custom" + base_url 是 Hermes 接任意 OpenAI 兼容端点的标准方式
        #（文档：base_url 覆盖 provider 直连，用提供的 api_key）。api_mode=chat_completions
        # 走 OpenAI /v1/chat/completions 格式（与 agentdock 的 OPENAI_BASE_URL 端点对齐）。
        # rt.openai_base_url / rt.api_key 是 agentdock 透传的 OpenAI 兼容端点。
        init_kwargs: dict[str, Any] = {
            "base_url": rt.openai_base_url or None,
            "api_key": rt.api_key or None,
            "provider": "custom",
            "api_mode": "chat_completions",
            "model": model,
            "max_iterations": rt.max_turns,
            "enabled_toolsets": _resolve_toolsets(list(allowed_tools)),
            "quiet_mode": True,          # 不让 AIAgent 自己往 stdout 打印
            "platform": "agentdock",
            "session_id": conv_id,
            "skip_context_files": True,  # 不读 Hermes 自带 CLAUDE/AGENTS，用 agentdock 的 systemPrompt
            "skip_memory": True,         # agentdock SQLite 已管历史，Hermes 不自持久化
        }

        agent = AIAgent(**init_kwargs)

        # system_prompt 与 thinking 通过 run_conversation 的参数传入（见 run_turn），
        # 这里先存到 agent 实例上，避免在 run_turn 里重复解析。
        agent._agentdock_system_prompt = system_prompt  # type: ignore[attr-defined]
        agent._agentdock_thinking = thinking            # type: ignore[attr-defined]
        agent._agentdock_rt = rt                        # type: ignore[attr-defined]
        return agent

    async def run_turn(
        self,
        agent: Any,
        prompt: str,
        conv_id: str,
        emitter: EventEmitter,
    ) -> None:
        loop = asyncio.get_running_loop()

        # 跨线程把 coroutine 投递回事件循环（emitter.emit_* 是 async）。
        # run_conversation 在 to_thread 里同步跑，回调在 worker 线程触发。
        def _emit(coro):
            try:
                asyncio.run_coroutine_threadsafe(coro, loop)
            except Exception:  # noqa: BLE001
                pass

        full_text_holder: dict[str, str] = {"text": ""}

        # Hermes 工具 call/result 不通过 tool_progress_callback 回传稳定 id（位置参数只有
        # event_type/name/preview/args）。用按 tool_name 的栈配对：started 压栈发 tool_call，
        # 对应 name 的下一次 completed/failed 弹栈发 tool_result。同名单工具嵌套时退化为 FIFO。
        _tool_stacks: dict[str, list[str]] = {}

        def _pop_rid(name: str) -> str:
            stack = _tool_stacks.get(name)
            if stack:
                return stack.pop()
            return ""

        def _push_rid(name: str, rid: str) -> None:
            _tool_stacks.setdefault(name, []).append(rid)

        def _stream_callback(delta):
            """run_conversation 的 stream_callback 形参：每 token 增量（str），结束哨兵 None。

            这是唯一的主流式通道（conversation_loop 的 LLM stream 循环逐 token 调用）。
            实测 stream_callback 与 agent.stream_delta_callback 会收到相同 token，两者都发
            chunk 会导致前端每个字符重复一次。故只在此处发 chunk。
            """
            if delta is None:
                return
            if isinstance(delta, str) and delta:
                full_text_holder["text"] += delta
                _emit(emitter.emit_chunk(delta))

        def _stream_delta_callback(delta):
            """agent.stream_delta_callback 属性：guardrail halt 等场景补发完整 final_response。

            与 stream_callback 收到相同 token（实测重叠），为避免重复 chunk，
            这里不发 emit_chunk；final 收口统一用 run_conversation 返回的 final_response。
            保留赋值仅为兼容 Hermes 内部对该属性的存在性检查。
            """
            return

        def _tool_progress_callback(event_type, tool_name=None, preview=None, args=None, **kwargs):
            """Hermes 工具进度回调（agent/tool_executor.py 位置参数）。

            签名：tool_progress_callback("tool.started"|"tool.completed"|"tool.failed",
                                         name, preview, display_args)
            位置参数对齐：(event_type, tool_name, preview, args)
            """
            if event_type == "tool.started":
                rid = str(uuid.uuid4())
                _push_rid(tool_name or "unknown", rid)
                _emit(emitter.emit_tool_call(tool_name or "unknown", rid, args or {}))
            elif event_type in ("tool.completed", "tool.failed"):
                rid = _pop_rid(tool_name or "unknown")
                ok = event_type == "tool.completed"
                result = preview if isinstance(preview, str) else (
                    json.dumps(preview, ensure_ascii=False, default=str)
                    if preview is not None else ""
                )
                _emit(emitter.emit_tool_result(ok, result, rid))

        def _thinking_callback(content):
            """推理/思考片段（reasoning content）。"""
            if isinstance(content, str) and content:
                _emit(emitter.emit_thinking(content))

        # 注入回调（Hermes 用实例属性暴露，非构造参数）
        for attr, cb in (
            ("stream_delta_callback", _stream_delta_callback),
            ("tool_progress_callback", _tool_progress_callback),
            ("thinking_callback", _thinking_callback),
            ("reasoning_callback", _thinking_callback),
        ):
            try:
                setattr(agent, attr, cb)
            except Exception as e:  # noqa: BLE001
                # 属性名若随版本变化，这里不崩但会静默无流式——打日志便于定位
                print(f"[hermes] WARN: failed to set callback {attr}: {e}", flush=True)

        system_prompt = getattr(agent, "_agentdock_system_prompt", None)

        def _run_blocking() -> dict[str, Any]:
            """在 worker 线程同步执行 run_conversation。

            stream_callback 是 run_conversation 的形参（主流式通道），必须在调用时传入，
            不能只靠实例属性 stream_delta_callback（后者只覆盖 guardrail halt 等少数场景）。
            """
            return agent.run_conversation(
                user_message=prompt,
                system_message=system_prompt,
                conversation_history=None,  # seeded 策略：历史已拼进 prompt（见 RunnerBackedEngine.buildSeededPrompt）
                stream_callback=_stream_callback,
            )

        try:
            result = await asyncio.to_thread(_run_blocking)
        except Exception as e:  # noqa: BLE001
            await emitter.emit_error(f"Hermes run_conversation failed: {e}")
            return

        # 以 result.final_response 为准补全 final（流式可能已发过 chunk，final 统一收口）
        final = ""
        if isinstance(result, dict):
            final = result.get("final_response", "") or ""
        if not final:
            final = full_text_holder["text"]
        await emitter.emit_final(final)

    async def close_agent(self, agent: Any) -> None:
        # AIAgent 无显式释放接口；如有 aclose 则调用
        aclose = getattr(agent, "aclose", None)
        if aclose is not None:
            try:
                ret = aclose()
                if asyncio.iscoroutine(ret):
                    await ret
            except Exception:  # noqa: BLE001
                pass

    async def interrupt(self, agent: Any) -> None:
        # 客户端断连时尝试打断；Hermes 可能无 interrupt 接口，则交给线程自然结束
        interrupt_fn = getattr(agent, "interrupt", None)
        if callable(interrupt_fn):
            try:
                interrupt_fn()
            except Exception:  # noqa: BLE001
                pass


ADAPTER = HermesAdapter()
