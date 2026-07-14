"""Nanobot adapter — 从 agent-runner-nanobot/runner.py 抽出的引擎特有逻辑。

只负责：根据 agentdock 模型配置生成 nanobot config、构造 Nanobot、用 StreamingHook
跑 process_direct 把原生事件翻译成 emitter 事件。公共骨架在 runner_core.server。
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from nanobot import Nanobot
from nanobot.agent.hook import AgentHook, AgentHookContext, AgentRunHookContext

from runner_core import EventEmitter, RunnerAdapter, RunnerRuntimeConfig

WORKSPACE_DIR = "/workspace"
MAX_TOOL_ITERATIONS = 30

# nanobot 启动时会 read_file AGENTS.md/SOUL.md/USER.md 加载行为/人格/用户档案
# (nanobot.agent.context.BOOTSTRAP_FILES)。新/老用户 workspace 没这些文件 →
# read_file 报 File not found，且浪费一轮 LLM 迭代。这里懒种一份 agentdock 统一人格
# 默认值（与 agentdock loadSystemPrompt 的 fallback 一致），让 nanobot 读到的是 agentdock
# 人格而非 nanobot 自带的噪音模板（cron/heartbeat/telegram 等）。
_DEFAULT_AGENTS_MD = """# Agent Behavior

你是运行在 agentdock 平台的 agent。可在隔离容器中读写文件、执行命令、调用工具完成任务。
- 用中文简洁直接地回答。
- 修改文件前先确认目标；危险或不可逆操作先征求同意。
- 把用户长期偏好记在 USER.md，长期事实记在 memory/MEMORY.md。
"""

_DEFAULT_SOUL_MD = """# Personality

你是 agentdock 的 agent，一个有帮助、务实、简洁的 AI 助手。风格直接、不啰嗦，遇到不确定就说明。
"""

_DEFAULT_USER_MD = """# User Profile

（用户尚未提供个人信息。随对话积累把长期偏好补充到这里。）
"""


def _seed_workspace_defaults(workspace: str) -> None:
    """workspace 缺 bootstrap 文件时种 agentdock 默认值。已存在的不覆盖。"""
    base = Path(workspace)
    try:
        base.mkdir(parents=True, exist_ok=True)
    except Exception:  # noqa: BLE001
        return
    defaults = {
        "AGENTS.md": _DEFAULT_AGENTS_MD,
        "SOUL.md": _DEFAULT_SOUL_MD,
        "USER.md": _DEFAULT_USER_MD,
    }
    for name, content in defaults.items():
        p = base / name
        if not p.exists():
            try:
                p.write_text(content, encoding="utf-8")
            except Exception:  # noqa: BLE001
                print(f"[nanobot] seed {name} failed", flush=True)


class NanobotAdapter(RunnerAdapter):
    engine = "nanobot"
    capabilities = {
        "streaming": True,
        "thinking": True,
        "tools": True,
        "image_gen": False,
        "max_turns": MAX_TOOL_ITERATIONS,
    }

    def options_signature(self, opts: dict[str, Any]) -> tuple:
        # config 不变就复用 Nanobot 实例（旧实现每次重建，这里补上复用）
        return (
            opts.get("model", ""),
            opts.get("apiKey", ""),
            opts.get("baseUrl", ""),
            opts.get("openaiBaseUrl", ""),
        )

    async def build_agent(
        self, conv_id: str, opts: dict[str, Any], rt: RunnerRuntimeConfig
    ) -> Nanobot:
        config_path = f"/tmp/nanobot-config-{conv_id}.json"
        cfg = _build_nanobot_config(
            api_key=opts.get("apiKey") or rt.api_key,
            base_url=opts.get("baseUrl") or rt.anthropic_base_url,
            openai_base_url=opts.get("openaiBaseUrl") or rt.openai_base_url,
            model=opts.get("model") or rt.model,
            workspace=rt.workspace,
        )
        Path(config_path).write_text(json.dumps(cfg, ensure_ascii=False), encoding="utf-8")
        _seed_workspace_defaults(rt.workspace)
        return Nanobot.from_config(config_path, workspace=rt.workspace)

    async def run_turn(
        self, agent: Nanobot, prompt: str, conv_id: str, emitter: EventEmitter
    ) -> None:
        hook = StreamingHook(emitter)
        # nanobot 的 hook 在 AgentLoop 构造时注入（self._extra_hooks），process_direct 不收 hooks 参数。
        # 每轮把 hook 赋给 _extra_hooks，非 ephemeral 调度时会合成进 CompositeHook 派发原生事件。
        agent._loop._extra_hooks = [hook]
        await agent._loop.process_direct(
            prompt,
            session_key=conv_id,
        )

    async def close_agent(self, agent: Nanobot) -> None:
        try:
            await agent.aclose()
        except Exception as e:  # noqa: BLE001
            print(f"[nanobot] aclose error: {e}")

    async def on_switch_workspace(self, rt: RunnerRuntimeConfig) -> None:
        # 清掉旧的 per-conv config 文件
        import glob
        for f in glob.glob("/tmp/nanobot-config-*.json"):
            try:
                Path(f).unlink()
            except Exception:
                pass


class StreamingHook(AgentHook):
    """把 nanobot 流式事件翻译成 agentdock 协议事件，喂给 EventEmitter。

    搬自 agent-runner-nanobot/runner.py:StreamingHook，把 queue.put_nowait 换成 emitter.emit_*。
    """

    def __init__(self, emitter: EventEmitter) -> None:
        super().__init__()
        self.emitter = emitter
        self._tools_emitted: set[str] = set()
        self._pending_tool_ids: list[str] = []
        self._final_emitted = False

    def wants_streaming(self) -> bool:
        return True

    async def on_stream(self, context: AgentHookContext, delta: str) -> None:
        if delta:
            await self.emitter.emit_chunk(delta)

    async def emit_reasoning(self, reasoning_content: str | None) -> None:
        if reasoning_content:
            await self.emitter.emit_thinking(reasoning_content)

    async def before_execute_tools(self, context: AgentHookContext) -> None:
        for call in context.tool_calls:
            key = f"{call.name}:{call.id}"
            if key not in self._tools_emitted:
                self._tools_emitted.add(key)
                self._pending_tool_ids.append(call.id)
                await self.emitter.emit_tool_call(call.name, call.id, call.arguments)

    async def after_iteration(self, context: AgentHookContext) -> None:
        # context.tool_results 和 context.tool_calls 按顺序一一对应（runner.py 里用 zip 配对）
        for result in context.tool_results:
            request_id = self._pending_tool_ids.pop(0) if self._pending_tool_ids else ""
            await self.emitter.emit_tool_result(True, result, request_id)

    async def after_run(self, context: AgentRunHookContext) -> None:
        if context.final_content and not self._final_emitted:
            self._final_emitted = True
            await self.emitter.emit_final(context.final_content)

    async def on_error(self, context: AgentRunHookContext) -> None:
        if context.error and not self._final_emitted:
            await self.emitter.emit_error(context.error)


def _build_nanobot_config(
    api_key: str,
    base_url: str,          # Anthropic 端点
    openai_base_url: str,    # OpenAI 兼容端点
    model: str,
    workspace: str = WORKSPACE_DIR,
) -> dict:
    """根据 agentdock 的模型配置生成 nanobot config.json。

    OpenAI 兼容端点的 model_id 原样透传（部分代理要求完整的 ``provider/model`` 形式，
    如 ``dashscope/deepseek-v4-pro``，拆掉前缀会报 ``model_id is not supported``）。
    因此非 claude 模型统一走 nanobot 的 ``custom``（openai_compat）provider 透传完整 id。
    claude 模型走 anthropic 端点，用裸名。
    """
    model_lower = model.lower()

    if "claude" in model_lower:
        nanobot_provider = "anthropic"
        api_base = base_url
        config_model = model.split("/", 1)[-1]  # 裸名，如 claude-sonnet-4-6
    else:
        nanobot_provider = "custom"  # openai_compat，原样透传完整 model id
        api_base = openai_base_url
        config_model = model  # 完整 id，如 dashscope/deepseek-v4-pro

    return {
        "agents": {
            "defaults": {
                "workspace": workspace,
                "model": config_model,
                "provider": nanobot_provider,
                "max_tool_iterations": MAX_TOOL_ITERATIONS,
                "timezone": "Asia/Shanghai",
                "bot_name": "nanobot",
            }
        },
        "providers": {
            nanobot_provider: {
                "api_key": api_key,
                "api_base": api_base,
            }
        },
    }


ADAPTER = NanobotAdapter()
