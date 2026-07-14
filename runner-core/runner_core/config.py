"""RunnerRuntimeConfig — runner 全局可变配置，/switch-workspace 时更新。

三个引擎原来各自维护一组全局变量（WORKSPACE_DIR / MODEL / API_KEY / BASE_URL ...），
这里把它们收成一份引擎无关的配置对象，adapter 通过它读到当前 workspace、model、密钥等。
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import Any


@dataclass
class RunnerRuntimeConfig:
    """运行时可变配置。/switch-workspace 会就地更新字段并同步到环境变量。"""

    workspace: str = "/workspace"
    model: str = "claude-sonnet-4-6"
    api_key: str = ""
    anthropic_base_url: str = ""
    openai_base_url: str = ""
    max_turns: int = 30
    allowed_tools: list[str] = field(
        default_factory=lambda: ["Read", "Write", "Edit", "Bash", "Glob", "Grep"]
    )
    port: int = 8080

    @classmethod
    def from_env(cls) -> "RunnerRuntimeConfig":
        return cls(
            workspace=os.environ.get("WORKSPACE_DIR", "/workspace"),
            model=os.environ.get("MODEL", "claude-sonnet-4-6"),
            api_key=(
                os.environ.get("OPENAI_API_KEY")
                or os.environ.get("ANTHROPIC_API_KEY")
                or ""
            ),
            anthropic_base_url=os.environ.get("ANTHROPIC_BASE_URL", ""),
            openai_base_url=os.environ.get("OPENAI_BASE_URL", ""),
            max_turns=int(os.environ.get("MAX_TURNS", "30")),
            port=int(os.environ.get("PORT", "8080")),
        )

    def update_from_switch(self, data: dict[str, Any]) -> None:
        """/switch-workspace 载荷更新配置 + 同步环境变量（SDK 可能读 env）。"""
        new_workspace = data.get("workspaceDir", self.workspace)
        new_api_key = data.get("apiKey")
        new_base_url = data.get("baseUrl")        # Anthropic 端点
        new_openai_base_url = data.get("openaiBaseUrl")
        new_model = data.get("model", self.model)
        new_allowed = data.get("allowedTools")

        self.workspace = new_workspace
        os.environ["WORKSPACE_DIR"] = new_workspace
        if new_api_key:
            self.api_key = new_api_key
            os.environ["OPENAI_API_KEY"] = new_api_key
            os.environ["ANTHROPIC_API_KEY"] = new_api_key
            os.environ["ANTHROPIC_AUTH_TOKEN"] = new_api_key
        if new_base_url:
            self.anthropic_base_url = new_base_url
            os.environ["ANTHROPIC_BASE_URL"] = new_base_url
        if new_openai_base_url:
            self.openai_base_url = new_openai_base_url
            os.environ["OPENAI_BASE_URL"] = new_openai_base_url
        if new_model:
            self.model = new_model
        if new_allowed and isinstance(new_allowed, list):
            self.allowed_tools = list(new_allowed)

    def health_dict(self) -> dict[str, Any]:
        return {
            "workspace": self.workspace,
            "model": self.model,
            "max_turns": self.max_turns,
        }
