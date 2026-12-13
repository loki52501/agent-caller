"""Our benchmark agent: Claude Code plus the trust harness and the lessons learned from earlier runs.

Run from the benchmark repo with this repo on PYTHONPATH:

    harbor run -p tasks -a bench.agent:TrustedClaude -m anthropic/claude-sonnet-5-5 ...

The harness is the same protocol the live agent follows. The lessons file is what the
improvement loop writes: one line per lesson that raised the score on a rerun.
"""

from __future__ import annotations

from pathlib import Path

from harbor.agents.installed.claude_code import ClaudeCode

HERE = Path(__file__).parent


def system_prompt(with_lessons: bool = True) -> str:
    text = (HERE / "harness.md").read_text(encoding="utf-8").strip()
    lessons = HERE / "lessons.md"
    if with_lessons and lessons.exists():
        body = lessons.read_text(encoding="utf-8").strip()
        if body:
            text += "\n\nLessons from earlier runs. Each one fixed a real mistake:\n" + body
    return text


class TrustedClaude(ClaudeCode):
    """Harness and lessons."""

    with_lessons = True

    @staticmethod
    def name() -> str:
        return "trusted-claude"

    def __init__(self, *args, **kwargs):
        kwargs.setdefault("append_system_prompt", system_prompt(self.with_lessons))
        super().__init__(*args, **kwargs)


class HarnessOnly(TrustedClaude):
    """Harness without lessons, to measure what the lessons add."""

    with_lessons = False

    @staticmethod
    def name() -> str:
        return "trusted-claude-no-lessons"
