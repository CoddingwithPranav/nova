"""What an account cannot make: kept across a restart, cleared when it makes one."""

from pathlib import Path
from typing import Any

from core.pool import AccountPool
from wrappers.gemini.main import note_capability
from wrappers.gemini.service import MediaNotReturnedError

NO_IMAGE_TOOL = (
    "Gemini did not invoke its image generation tool. Image generation requires a "
    "signed-in 18+ account and a supported country/language."
)


class FakeClient:
    def __init__(self, name: str) -> None:
        self.id = name
        self.account = None

    def state(self) -> dict[str, Any]:
        return {"account": self.id, "ready": True, "detail": None}

    async def close(self) -> None:
        return None


def pool_of(*names: str, capability_file: Path | None = None) -> AccountPool:
    return AccountPool.of([FakeClient(name) for name in names], pacing=(0, 0), capability_file=capability_file)


def test_a_missing_tool_is_kept_across_a_restart_until_the_account_makes_one(tmp_path: Path) -> None:
    file = tmp_path / "caps.json"
    pool = pool_of("p7", "p10", capability_file=file)
    pool.mark_missing("p7", "image", NO_IMAGE_TOOL)
    first = pool.states["p7"].missing["image"]["since"]
    pool.mark_missing("p7", "image", NO_IMAGE_TOOL)  # the first time it was seen stays

    again = pool_of("p7", "p10", capability_file=file)
    assert again.states["p7"].missing["image"]["since"] == first
    assert again.states["p10"].missing == {}

    again.mark_capable("p7", "image")
    assert again.states["p7"].missing == {}
    assert pool_of("p7", capability_file=file).states["p7"].missing == {}


def test_only_a_tool_that_did_not_run_marks_the_account() -> None:
    pool = pool_of("p7")
    note_capability(pool, "p7", "image", RuntimeError("Gemini timed out"))
    note_capability(pool, "p7", "image", MediaNotReturnedError("Gemini returned no generated image."))
    assert pool.states["p7"].missing == {}
    note_capability(pool, "p7", "image", MediaNotReturnedError(NO_IMAGE_TOOL))
    note_capability(pool, "p7", "music", MediaNotReturnedError(NO_IMAGE_TOOL))  # wrong kind
    assert list(pool.states["p7"].missing) == ["image"]
