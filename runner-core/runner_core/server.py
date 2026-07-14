"""RunnerServer — 三个 runner.py 的公共骨架。

把 aiohttp app、/health、/run-stream（SSE）、/switch-workspace、per-conv 缓存、
idle 清理全部收口到这里。adapter 只负责 build_agent / run_turn / close_agent。

启动：python -m runner_core.server <adapter_path>
  adapter_path 形如 "adapters.claude_sdk:ClaudeSdkAdapter"
"""

from __future__ import annotations

import asyncio
import importlib
import json
import os
import sys
import time
from typing import Any

from aiohttp import web

from .base import RunnerAdapter
from .config import RunnerRuntimeConfig
from .emitter import EventEmitter
from .skills import link_user_skills_into_user_dir

IDLE_TIMEOUT_SEC = 10 * 60  # agent 空闲 10 分钟自动释放


class RunnerServer:
    """持有一个 adapter + 运行时配置，管理 per-conv agent 缓存与 HTTP 路由。"""

    def __init__(self, adapter: RunnerAdapter, rt: RunnerRuntimeConfig | None = None) -> None:
        self.adapter = adapter
        self.rt = rt or RunnerRuntimeConfig.from_env()

        # per-conv 缓存（引擎无关命名）
        self._agents: dict[str, Any] = {}
        self._agent_sigs: dict[str, tuple] = {}
        self._agent_locks: dict[str, asyncio.Lock] = {}
        self._agent_last_used: dict[str, float] = {}

    # ---------- agent 缓存 ----------

    async def _drop_agent(self, conv_id: str) -> None:
        agent = self._agents.pop(conv_id, None)
        self._agent_sigs.pop(conv_id, None)
        self._agent_last_used.pop(conv_id, None)
        if agent is not None:
            try:
                await self.adapter.close_agent(agent)
            except Exception as e:
                print(
                    f"[runner_core] close_agent error for {conv_id}: {e}",
                    file=sys.stderr,
                )

    async def _get_or_create_agent(self, conv_id: str, opts: dict[str, Any]) -> Any:
        """调用方必须持有 per-conv 锁。签名变化时重建。"""
        new_sig = self.adapter.options_signature(opts)
        cur_sig = self._agent_sigs.get(conv_id)
        if cur_sig is not None and cur_sig != new_sig:
            print(
                f"[runner_core] Options changed for {conv_id}, recreating agent",
                file=sys.stderr,
            )
            await self._drop_agent(conv_id)

        agent = self._agents.get(conv_id)
        if agent is None:
            agent = await self.adapter.build_agent(conv_id, opts, self.rt)
            self._agents[conv_id] = agent
            self._agent_sigs[conv_id] = new_sig
            print(
                f"[runner_core] Created {self.adapter.engine} agent for {conv_id}",
                file=sys.stderr,
            )

        self._agent_last_used[conv_id] = time.time()
        return agent

    # ---------- HTTP handlers ----------

    async def health_handler(self, request: web.Request) -> web.Response:
        return web.json_response(
            {
                "status": "ok",
                "engine": self.adapter.engine,
                "capabilities": self.adapter.capabilities,
                **self.rt.health_dict(),
                "active_agents": len(self._agents),
                **self.adapter.health_extra(),
            }
        )

    async def switch_workspace_handler(self, request: web.Request) -> web.Response:
        try:
            data = await request.json()
        except Exception:
            return web.json_response({"error": "Invalid JSON"}, status=400)

        dropped = list(self._agents.keys())
        for conv_id in dropped:
            await self._drop_agent(conv_id)

        self.rt.update_from_switch(data)
        await self.adapter.on_switch_workspace(self.rt)

        # 重新链接用户 skills（workspace 变了，用户技能可能不同）
        link_user_skills_into_user_dir()

        print(
            f"[runner_core] Switched workspace to {self.rt.workspace}, "
            f"dropped {len(dropped)} agent(s)",
            file=sys.stderr,
        )
        return web.json_response({"status": "ok", "workspace": self.rt.workspace})

    async def run_stream_handler(self, request: web.Request) -> web.StreamResponse:
        try:
            data = await request.json()
        except Exception:
            return web.json_response({"error": "Invalid JSON"}, status=400)

        prompt = data.get("prompt", "")
        options = data.get("options", {})
        conv_id = data.get("conversationId") or "default"

        if not prompt:
            return web.json_response({"error": "Missing prompt"}, status=400)

        response = web.StreamResponse(
            status=200,
            headers={
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "Access-Control-Allow-Origin": "*",
            },
        )
        await response.prepare(request)

        # 同 conv 串行执行，防止并发撕坏 agent 状态
        lock = self._agent_locks.setdefault(conv_id, asyncio.Lock())

        async with lock:
            agent_corrupted = False
            agent: Any = None
            try:
                t0 = time.time()
                agent = await self._get_or_create_agent(conv_id, options)
                print(
                    f"[Perf] get_agent: {(time.time()-t0)*1000:.0f}ms (conv={conv_id})",
                    file=sys.stderr,
                )

                queue: asyncio.Queue = asyncio.Queue()
                emitter = EventEmitter(queue)

                async def run_task() -> None:
                    try:
                        await self.adapter.run_turn(agent, prompt, conv_id, emitter)
                    except Exception as e:  # noqa: BLE001
                        print(
                            f"[runner_core] Error in run_turn: {e}",
                            file=sys.stderr,
                        )
                        nonlocal agent_corrupted
                        agent_corrupted = True
                        await emitter.emit_error(str(e))
                    finally:
                        emitter.emit_done()

                asyncio.create_task(run_task())

                while True:
                    ev = await queue.get()
                    if ev is None:
                        break
                    try:
                        await response.write(
                            f"data: {json.dumps(ev, ensure_ascii=False)}\n\n".encode()
                        )
                    except (ConnectionResetError, asyncio.CancelledError):
                        # 客户端断连：打断 agent，标记损坏
                        try:
                            await self.adapter.interrupt(agent)
                        except Exception:
                            pass
                        agent_corrupted = True
                        break
                    self._agent_last_used[conv_id] = time.time()

                if not agent_corrupted:
                    try:
                        await response.write(b'data: {"type":"done"}\n\n')
                    except Exception:
                        pass
            except Exception as e:  # noqa: BLE001
                print(f"[runner_core] Error in run_stream: {e}", file=sys.stderr)
                agent_corrupted = True
                try:
                    err_ev = {"type": "error", "message": str(e)}
                    await response.write(
                        f"data: {json.dumps(err_ev)}\n\n".encode()
                    )
                except Exception:
                    pass
            finally:
                if agent_corrupted:
                    # 状态可疑 — 摧毁，下次重建
                    await self._drop_agent(conv_id)
                try:
                    await response.write_eof()
                except Exception:
                    pass

        return response

    # ---------- 后台清理 ----------

    async def cleanup_idle_loop(self) -> None:
        """每 60s 清理空闲超过 IDLE_TIMEOUT_SEC 的 agent。"""
        while True:
            try:
                await asyncio.sleep(60)
                now = time.time()
                to_drop = [
                    cid
                    for cid, last in list(self._agent_last_used.items())
                    if now - last > IDLE_TIMEOUT_SEC
                ]
                for conv_id in to_drop:
                    lock = self._agent_locks.get(conv_id)
                    # 只清空闲（未持锁）的，避免抢正在执行的请求
                    if lock and not lock.locked():
                        async with lock:
                            if (
                                conv_id in self._agent_last_used
                                and time.time() - self._agent_last_used[conv_id]
                                > IDLE_TIMEOUT_SEC
                            ):
                                print(
                                    f"[runner_core] Cleaning up idle agent {conv_id}",
                                    file=sys.stderr,
                                )
                                await self._drop_agent(conv_id)
            except asyncio.CancelledError:
                break
            except Exception as e:  # noqa: BLE001
                print(f"[runner_core] Cleanup loop error: {e}", file=sys.stderr)

    # ---------- app 装配 ----------

    def build_app(self) -> web.Application:
        app = web.Application()
        app.router.add_get("/health", self.health_handler)
        app.router.add_post("/run-stream", self.run_stream_handler)
        app.router.add_post("/switch-workspace", self.switch_workspace_handler)
        app.on_startup.append(self._on_startup)
        app.on_cleanup.append(self._on_cleanup)
        return app

    async def _on_startup(self, app: web.Application) -> None:
        link_user_skills_into_user_dir()
        app["cleanup_task"] = asyncio.create_task(self.cleanup_idle_loop())
        print(
            f"{self.adapter.engine} Runner (runner_core) listening on port {self.rt.port}",
            flush=True,
        )
        print(f"Workspace: {self.rt.workspace}", flush=True)
        print(f"Model: {self.rt.model}", flush=True)

    async def _on_cleanup(self, app: web.Application) -> None:
        task = app.get("cleanup_task")
        if task:
            task.cancel()
        for conv_id in list(self._agents.keys()):
            await self._drop_agent(conv_id)


def _load_adapter(adapter_path: str) -> RunnerAdapter:
    """adapter_path 形如 'adapters.claude_sdk:ClaudeSdkAdapter'。"""
    # 确保 /app（adapters 所在目录）可被 import
    cwd = os.getcwd()
    if cwd not in sys.path:
        sys.path.insert(0, cwd)

    if ":" in adapter_path:
        module_name, attr = adapter_path.split(":", 1)
    else:
        module_name, attr = adapter_path, "ADAPTER"

    module = importlib.import_module(module_name)
    obj = getattr(module, attr)
    if isinstance(obj, RunnerAdapter):
        return obj
    if isinstance(obj, type) and issubclass(obj, RunnerAdapter):
        return obj()
    raise TypeError(
        f"{adapter_path} 不是 RunnerAdapter 实例或子类，而是 {type(obj).__name__}"
    )


def main() -> None:
    if len(sys.argv) < 2:
        print(
            "Usage: python -m runner_core.server <adapter_path>\n"
            "  adapter_path 例: adapters.claude_sdk:ClaudeSdkAdapter",
            file=sys.stderr,
        )
        sys.exit(2)

    adapter = _load_adapter(sys.argv[1])
    server = RunnerServer(adapter)
    app = server.build_app()
    web.run_app(
        app,
        host="0.0.0.0",
        port=server.rt.port,
        print=None,
        access_log=None,
    )


if __name__ == "__main__":
    main()
