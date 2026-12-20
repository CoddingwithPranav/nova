"""The conversation flattener: the fix for an API that discarded history."""

import pytest

from core.prompts import MAX_PROMPT_CHARS, PromptTooLongError, flatten


class Message:
    def __init__(self, role: str, content: str) -> None:
        self.role = role
        self.content = content


def test_one_user_message_is_sent_verbatim() -> None:
    # The overwhelmingly common case. Wrapping it in "User: ..." would change how
    # the model reads it for no gain.
    assert flatten([Message("user", "Say PONG")]) == "Say PONG"


def test_a_conversation_keeps_every_turn_in_order() -> None:
    # The bug this replaces: only messages[-1] was sent, so a caller who posted a
    # conversation got an answer that had never seen it - and nothing said so.
    rendered = flatten([
        Message("system", "Be terse."),
        Message("user", "name a bird"),
        Message("assistant", "A robin."),
        Message("user", "and its colour?"),
    ])

    assert rendered == (
        "System: Be terse.\n\n"
        "User: name a bird\n\n"
        "Assistant: A robin.\n\n"
        "User: and its colour?"
    )


def test_the_turn_being_answered_is_last() -> None:
    # What makes the transcript read as a question rather than a document.
    rendered = flatten([Message("user", "first"), Message("user", "second")])

    assert rendered.rstrip().endswith("second")


def test_an_unknown_role_is_labelled_rather_than_dropped() -> None:
    # A caller who invents a role should see it in the transcript, not lose the
    # turn silently - which is the very failure this module exists to end.
    rendered = flatten([Message("user", "hi"), Message("critic", "too brief")])

    assert "Critic: too brief" in rendered


def test_blank_turns_are_skipped_not_rendered_as_empty_labels() -> None:
    rendered = flatten([Message("system", "   "), Message("user", "hi")])

    assert rendered == "User: hi"


def test_a_conversation_longer_than_the_composer_is_refused() -> None:
    # Silently truncating is the one thing this must never do: the caller would
    # get an answer to a question they did not ask.
    with pytest.raises(PromptTooLongError) as raised:
        flatten([Message("user", "x" * (MAX_PROMPT_CHARS + 1))])

    assert str(MAX_PROMPT_CHARS) in str(raised.value)


def test_an_empty_conversation_is_refused() -> None:
    with pytest.raises(ValueError):
        flatten([])
    with pytest.raises(ValueError):
        flatten([Message("user", "   ")])


def test_fit_to_budget_keeps_the_system_prompt_and_the_newest_turns() -> None:
    from core.prompts import fit_to_budget

    history = [Message("system", "Be terse.")]
    for turn in range(20):
        history.append(Message("user", f"question {turn} " + "x" * 50))
        history.append(Message("assistant", f"answer {turn} " + "y" * 50))
    history.append(Message("user", "and the last one?"))

    kept, dropped = fit_to_budget(history, max_chars=600)

    assert dropped > 0
    assert kept[0].content == "Be terse."
    assert kept[-1].content == "and the last one?"
    # What survives is the most recent stretch, in order.
    assert "answer 19" in kept[-2].content
    assert len(flatten(kept, max_chars=600)) <= 600
    assert len(kept) + dropped == len(history)


def test_fit_to_budget_leaves_a_fitting_conversation_alone() -> None:
    from core.prompts import fit_to_budget

    history = [Message("user", "hi"), Message("assistant", "hello"), Message("user", "?")]

    assert fit_to_budget(history, max_chars=1000) == (history, 0)


def test_fit_to_budget_cannot_shrink_a_single_huge_turn() -> None:
    from core.prompts import fit_to_budget

    kept, dropped = fit_to_budget([Message("user", "z" * 100)], max_chars=10)

    assert dropped == 0
    with pytest.raises(PromptTooLongError):
        flatten(kept, max_chars=10)
