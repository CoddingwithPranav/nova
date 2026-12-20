"""Turn an OpenAI-style `messages` array into the one prompt a web app can take.

These wrappers drive chat *web apps*, whose composer takes a single block of
text. The API accepts a `messages` array for compatibility, and for a long time
it sent only `messages[-1]` - so a caller who posted a conversation got an answer
with no knowledge of it and no warning. Everything here exists to make the array
mean what it says.

There is no server-side thread any more: each request is one chat, opened and
closed. The whole context therefore has to travel in the prompt, which is exactly
how the OpenAI API behaves.
"""

from collections.abc import Sequence
from typing import Protocol

# What a composer will take in one go. ChatGPT and Qwen both stop accepting input
# somewhere around here, and silently truncating a conversation is the failure
# this whole module exists to prevent - so it is reported instead.
MAX_PROMPT_CHARS = 32_000

# How each turn is introduced. Anything unrecognised is labelled by its own role,
# capitalised, rather than dropped: a caller who invents a role should see it in
# the transcript instead of losing the turn.
ROLE_LABELS = {
    "system": "System",
    "user": "User",
    "assistant": "Assistant",
    "tool": "Tool",
}


class Message(Protocol):
    role: str
    content: str


class PromptTooLongError(ValueError):
    """The flattened conversation is longer than a composer will accept."""


def label_for(role: str) -> str:
    return ROLE_LABELS.get(role.lower().strip(), role.strip().capitalize() or "User")


def _rendered_length(messages: Sequence[Message]) -> int:
    """What `flatten` would produce, measured without building it."""
    if len(messages) == 1 and messages[0].role.lower().strip() in ("user", ""):
        return len(messages[0].content.strip())
    parts = [
        len(label_for(m.role)) + 2 + len(m.content.strip())
        for m in messages
        if m.content.strip()
    ]
    return sum(parts) + 2 * max(0, len(parts) - 1)


def fit_to_budget(
    messages: Sequence[Message], max_chars: int = MAX_PROMPT_CHARS
) -> tuple[list[Message], int]:
    """Drop the oldest turns until the conversation fits a composer.

    For server-side history, which grows without bound. Every system message is
    kept - it is the caller's standing instruction, not history - and so is the
    last turn, which is the thing being answered. What goes is the oldest of the
    rest, one at a time. Returns the kept messages and how many were dropped, so
    the caller can say so rather than lose context silently.

    A conversation that cannot fit even after that (a single enormous turn) is
    returned as it is, and `flatten` reports it.
    """
    kept = list(messages)
    dropped = 0
    while _rendered_length(kept) > max_chars:
        index = next(
            (
                i
                for i, message in enumerate(kept[:-1])
                if message.role.lower().strip() != "system"
            ),
            None,
        )
        if index is None:
            break
        del kept[index]
        dropped += 1
    return kept, dropped


def flatten(messages: Sequence[Message], max_chars: int = MAX_PROMPT_CHARS) -> str:
    """Render a conversation as a single prompt.

    A lone user message is sent **verbatim** - no label, no preamble. That is the
    overwhelmingly common case, and wrapping it in "User: ..." would change how
    the model reads it for no gain.

    Anything longer becomes a labelled transcript in order, so the model can see
    who said what. The last turn is left as the final line, which is what makes
    it read as the thing being answered.
    """
    if not messages:
        raise ValueError("A chat completion needs at least one message.")

    if len(messages) == 1 and messages[0].role.lower().strip() in ("user", ""):
        prompt = messages[0].content.strip()
    else:
        prompt = "\n\n".join(
            f"{label_for(message.role)}: {message.content.strip()}"
            for message in messages
            if message.content.strip()
        )

    if not prompt:
        raise ValueError("A chat completion needs at least one non-empty message.")
    if len(prompt) > max_chars:
        raise PromptTooLongError(
            f"The conversation flattens to {len(prompt)} characters, and the "
            f"composer accepts about {max_chars}. Send fewer turns, or "
            "summarise the earlier ones - there is no server-side thread to fall "
            "back on."
        )
    return prompt


def as_prompt(messages: Sequence[Message]) -> str:
    """`flatten`, with a bad conversation reported as the caller's mistake.

    Lives here rather than in each wrapper because both of them need exactly
    this, and the repo's rule is to extend the shared module rather than grow a
    second copy of it.
    """
    from fastapi import HTTPException

    try:
        return flatten(messages)
    except (PromptTooLongError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
