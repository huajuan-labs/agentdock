"""OpenClaw-mini adapter — 通过 spawn node bridge.js 跑 openclaw-mini 核心。

openclaw-mini 是 TS 项目，没有 Python SDK。这里沿用 nanobot 的"容器内装核心 + Python adapter"
模式：容器里装 node + openclaw-mini npm 包，adapter 用 asyncio.subprocess spawn
bridge.js，通过 stdin/stdout 的 ndjson 桥接。

公共骨架（aiohttp/SSE/缓存/idle/switch-workspace）在 runner_core.server，这里只实现
RunnerAdapter ABC：build_agent 准备配置，run_turn spawn bridge 并翻译 ndjson 事件。
"""

from __future__ import annotations

import asyncio
import json
import os
from typing import Any

from runner_core import EventEmitter, RunnerAdapter, RunnerRuntimeConfig

# bridge.js 相对 /app 的路径（COPY 进容器后位于 /app/bridge.js）
BRIDGE_PATH = os.environ.get("OPENCLAW_BRIDGE", "/app/bridge.js")


class OpenClawMiniAdapter(RunnerAdapter):
    engine = "openclaw-mini"
    capabilities = {
        "streaming": True,
        "thinking": True,
        "tools": True,
        "image_gen": False,
        "max_turns": 30,
    }

    def options_signature(self, opts: dict[str, Any]) -> tuple:
        # model/systemPrompt 变了就重建（agent 实例其实每轮 spawn，签名主要影响缓存判断）
        return (
            opts.get("model", ""),
            opts.get("systemPrompt", ""),
        )

    async def build_agent(
        self, conv_id: str, opts: dict[str, Any], rt: RunnerRuntimeConfig
    ) -> dict[str, Any]:
        # openclaw-mini 每轮独立 spawn，没有常驻 agent 实例。
        # 这里把运行时配置打包成 dict，run_turn 直接用。
        return {
            "conv_id": conv_id,
            "model": opts.get("model") or rt.model,
            "system_prompt": opts.get("systemPrompt", ""),
            "workspace": rt.workspace,
            "api_key": opts.get("apiKey") or rt.api_key,
            "base_url": opts.get("openaiBaseUrl") or rt.openai_base_url,
        }

    async def run_turn(
        self,
        agent: dict[str, Any],
        prompt: str,
        conv_id: str,
        emitter: EventEmitter,
    ) -> None:
        cfg = {
            "op": "start",
            "session": conv_id,
            "prompt": prompt,
            "workspace": agent["workspace"],
            "model": agent["model"],
            "apiKey": agent["api_key"],
            "baseUrl": agent["base_url"],
            "systemPrompt": agent["system_prompt"],
        }

        proc = await asyncio.create_subprocess_exec(
            "node", BRIDGE_PATH,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )

        final_emitted = False

        async def _read_stderr() -> None:
            # 把 bridge 的 stderr 透到 runner stderr，方便调试
            assert proc.stderr is not None
            while True:
                line = await proc.stderr.readline()
                if not line:
                    break
                print(f"[openclaw-bridge] {line.decode(errors='replace').rstrip()}", flush=True)

        asyncio.create_task(_read_stderr())

        try:
            assert proc.stdin is not None and proc.stdout is not None
            proc.stdin.write((json.dumps(cfg) + "\n").encode())
            await proc.stdin.drain()
            # 关键：写完配置就 EOF stdin。bridge 的 readline 在收到 EOF 前不会触发
            # "close" 事件，但 Agent.run() 是纯消费 cfg 的，不需要后续 stdin。
            # 不关闭 stdin 时，rl.on("close") 不会触发 → bridge 主线程在 run()
            # 完成后仍挂着等输入，proc.stdout 不 EOF → adapter 的 readline 卡住，
            # 读不到 bridge 在 run() resolve 后才写的 final → SSE 永不结束。
            proc.stdin.close()

            full_text = ""
            while True:
                line = await proc.stdout.readline()
                if not line:
                    break
                line = line.strip()
                if not line:
                    continue
                try:
                    ev = json.loads(line)
                except Exception:  # noqa: BLE001
                    continue
                etype = ev.get("type")
                if etype == "session_init":
                    await emitter.emit_raw({
                        "type": "session_init",
                        "sessionId": ev.get("sessionId", conv_id),
                        "model": agent["model"],
                    })
                elif etype == "message_delta":
                    delta = ev.get("delta", "")
                    if delta:
                        full_text += delta
                        await emitter.emit_chunk(delta)
                elif etype == "thinking_delta":
                    thinking = ev.get("delta", "")
                    if thinking:
                        await emitter.emit_thinking(thinking)
                elif etype == "tool_call":
                    await emitter.emit_tool_call(
                        ev.get("name", "unknown"),
                        ev.get("id", ""),
                        ev.get("args", {}),
                    )
                elif etype == "tool_result":
                    await emitter.emit_tool_result(
                        bool(ev.get("ok", True)),
                        ev.get("result", ""),
                        ev.get("id", ""),
                    )
                elif etype == "final":
                    final_emitted = True
                    # bridge 累积的 full_text 可能比我们这边更全（理论上应一致）
                    await emitter.emit_final(ev.get("content", full_text))
                elif etype == "error":
                    await emitter.emit_error(ev.get("message", "openclaw error"))
                    return
        finally:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await proc.wait()

        if not final_emitted:
            await emitter.emit_final("")

    async def close_agent(self, agent: Any) -> None:
        # 每轮 spawn，无常驻资源
        return None

    async def interrupt(self, agent: Any) -> None:
        # bridge 进程在 run_turn 结束时已被 kill；中断由 runner_core 断连机制处理
        return None


ADAPTER = OpenClawMiniAdapter()
