from wrappers.flow.client import _model_name


def test_model_labels_lose_their_emoji_and_ligature():
    # Flow's menu draws an emoji before every family (2026-10-31).
    assert _model_name("🍌 Nano Banana 2.1") == "Nano Banana 2.1"
    assert _model_name(" 🎬 Omni 1.1 Flash ").lower().startswith("omni 1.1 flash")
    assert _model_name("Veo 3.1 - Fast") == "Veo 3.1 - Fast"


def test_the_prompt_is_never_read_as_flow_saying_the_account_is_spent():
    from wrappers.flow.client import SPENT_WORDS, _without_prompt

    prompt = "A cartoon shop that ran out of credits, daily limit reached sign"
    tile = "Failed. A cartoon shop that ran out of credits, daily limit reached sign"
    assert not SPENT_WORDS.search(_without_prompt(tile, prompt))
    assert SPENT_WORDS.search(_without_prompt("You are out of credits. " + prompt, prompt))


def test_omni_1_2_has_no_stand_in():
    # Operator, 2026-11-07: Omni 1.2 at 15 s and nothing else.
    from wrappers.flow.client import REQUIRED_SETTINGS, model_candidates

    assert model_candidates("Omni 1.2") == ["Omni 1.2"]
    assert {"model", "duration"} <= REQUIRED_SETTINGS
