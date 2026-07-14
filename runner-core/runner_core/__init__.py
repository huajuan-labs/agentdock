"""runner_core — agentdock agent runner 的共享内核。

各引擎镜像 FROM agentdock-runner-base，只需提供一个实现 RunnerAdapter 的 adapter 模块，
通过 `python -m runner_core.server <adapter_path>` 启动。
"""

from .config import RunnerRuntimeConfig
from .emitter import EventEmitter
from .base import RunnerAdapter, AdapterCapabilities

__all__ = ["RunnerRuntimeConfig", "EventEmitter", "RunnerAdapter", "AdapterCapabilities"]
