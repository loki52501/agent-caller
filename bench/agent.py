"""Our benchmark agents: a stock coding agent plus the trust harness and the lessons from earlier runs.

Run from the benchmark repo with this repo on PYTHONPATH:

    harbor run -p tasks -a bench.agent:TrustedCodex -m openai/gpt-6.2-astra ...

The harness is the protocol the live agent follows. The lessons file is what the
improvement loop writes: one line per lesson that raised the score on a rerun.
Both reach the agent through Harbor's prompt template, so the same text works on any agent.
"""

from __future__ import annotations

import tempfile
from pathlib import Path

from harbor.agents.installed.claude_code import ClaudeCode
from harbor.agents.installed.codex import Codex

HERE = Path(__file__).parent


def prompt_text(with_lessons: bool) -> str:
    text = (HERE / "harness.md").read_text(encoding="utf-8").strip()
    lessons = HERE / "lessons.md"
    if with_lessons and lessons.exists():
        body = lessons.read_text(encoding="utf-8").strip()
        if body:
            text += "\n\nLessons from earlier runs. Each one fixed a real mistake, and each one overrides the protocol above where they differ:\n" + body
    return text


def template_path(with_lessons: bool) -> Path:
    """Writes the Jinja template Harbor renders the instruction into."""
    body = prompt_text(with_lessons).replace("{", "(").replace("}", ")")
    path = Path(tempfile.gettempdir()) / f"agent-caller-prompt-{'lessons' if with_lessons else 'harness'}.j2"
    path.write_text(body + "\n\nThe chore, in the user's words:\n\n{{ instruction }}\n", encoding="utf-8")
    return path


class _Trusted:
    with_lessons = True

    def __init__(self, *args, **kwargs):
        kwargs.setdefault("prompt_template_path", str(template_path(self.with_lessons)))
        super().__init__(*args, **kwargs)


class TrustedCodex(_Trusted, Codex):
    """Codex with the harness and the lessons."""

    @staticmethod
    def name() -> str:
        return "trusted-codex"


class HarnessCodex(_Trusted, Codex):
    """Codex with the harness only, to measure what the lessons add."""

    with_lessons = False

    @staticmethod
    def name() -> str:
        return "harness-codex"


class TrustedClaude(_Trusted, ClaudeCode):
    """Claude Code with the harness and the lessons."""

    @staticmethod
    def name() -> str:
        return "trusted-claude"
