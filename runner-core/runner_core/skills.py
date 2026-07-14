"""link_user_skills_into_user_dir — 公共 skills 软链实现。

从 agent-runner/runner.py 和 agent-runner-deepagent/runner.py 抽出（两份完全相同）。
把 /workspace/.agentdock/skills/<name>/ 软链到 /home/runner/.claude/skills/<name>，
让 Claude SDK 通过 setting_sources=["user","project"] 的 "user" 源发现用户技能，
无需在用户工作区创建 .claude 目录污染。系统级技能已在镜像里 COPY 到
/home/runner/.claude/skills/，同名时用户覆盖系统。
"""

from __future__ import annotations

import os
import shutil
import sys

USER_SKILLS_SRC = "/workspace/.agentdock/skills"
TARGET_DIR = "/home/runner/.claude/skills"


def link_user_skills_into_user_dir() -> None:
    if not os.path.isdir(USER_SKILLS_SRC):
        return
    os.makedirs(TARGET_DIR, exist_ok=True)
    try:
        for entry in os.listdir(USER_SKILLS_SRC):
            src = os.path.join(USER_SKILLS_SRC, entry)
            dst = os.path.join(TARGET_DIR, entry)
            if not os.path.isdir(src):
                continue
            # 用户技能优先：清掉同名系统技能或旧 symlink
            if os.path.islink(dst):
                os.unlink(dst)
            elif os.path.isdir(dst):
                shutil.rmtree(dst)
            os.symlink(src, dst)
            print(f"[runner_core] Linked user skill: {entry}", file=sys.stderr)
    except Exception as e:
        print(f"[runner_core] Failed to link user skills: {e}", file=sys.stderr)
