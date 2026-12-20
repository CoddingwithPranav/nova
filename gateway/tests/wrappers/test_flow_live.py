"""Real generations against the real Flow, run only when you ask for them.

Everything else in the suite mocks the browser (or checks selectors against
captured markup), which cannot answer the question that matters: does Flow
take the picture and render a clip from it? Three cases, one render each:

1. Frames, Start only — today's image-to-video, as a regression check.
2. Frames, Start and End — animating from one picture to another.
3. Ingredients — three reference images, Flow's subject/style lock.

Opt-in, because each one spends credits (about 12 on Omni):

    FLOW_LIVE_TEST=1 FLOW_LIVE_ACCOUNT=hnjqmo7s-profile-1 \\
      uv run pytest tests/wrappers/test_flow_live.py -m browser -s [-k frames_end]

`FLOW_HEADLESS=false` shows the browser (development); leave it unset for the
run that counts — the server runs headless. **Stop the gateway first**: one
process per Playwright profile (AGENTS.md lesson 18). Clips are copied to
`var/output/flow-live/` for a person to watch.
"""

from __future__ import annotations

import base64
import os
import shutil
import tempfile
from datetime import UTC, datetime
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from wrappers.flow.main import Settings, create_app

pytestmark = [
    pytest.mark.slow,
    # Without this the conftest guard refuses the Playwright launch, and blames
    # Firefox while doing it (AGENTS.md lesson 81).
    pytest.mark.browser,
    pytest.mark.skipif(
        os.environ.get("FLOW_LIVE_TEST") != "1",
        reason="Set FLOW_LIVE_TEST=1 to run real Flow generations (uses credits).",
    ),
]

PICTURES = Path(__file__).resolve().parents[1] / "fixtures" / "flow_live"
KEEP = Path("var/output/flow-live")
# What the client says when it attached less than it was given — a clip made
# without its picture must fail this test, not pass it.
DROPPED = ("would not take the image", "reference images as ingredients", "accepted only")


def picture(name: str) -> str:
    return "data:image/png;base64," + base64.b64encode((PICTURES / name).read_bytes()).decode()


@pytest.fixture(scope="module")
def live() -> TestClient:
    settings = Settings(
        # Three renders back to back, still spaced like a person: the default
        # batch of two would rest ten minutes before the third. Its own pacing
        # record, so the gateway's earlier renders do not hold the test.
        FLOW_BUDGET_FILE=str(Path(tempfile.mkdtemp()) / "flow-video-budget.json"),
        FLOW_VIDEOS_PER_BATCH=3,
        FLOW_VIDEO_GAP_MIN_SECONDS=30,
        FLOW_VIDEO_GAP_MAX_SECONDS=45,
    )
    # The local .env's key, when it sets one; the routes are protected by it.
    headers = {"X-API-Key": settings.wrapper_api_key} if settings.wrapper_api_key else {}
    with TestClient(create_app(settings), headers=headers) as client:
        yield client


def render(client: TestClient, name: str, body: dict) -> dict:
    account = os.environ.get("FLOW_LIVE_ACCOUNT")
    payload = {"model": "Omni 1.1 Flash", "duration": 8, "aspect_ratio": "9:16", "output_count": 1, **body}
    if account:
        payload["account"] = account
    started = datetime.now(UTC).timestamp()
    response = client.post("/v1/video/generate", json=payload)
    assert response.status_code == 200, response.text
    job = response.json()
    print(f"\n{name}: {job['status']} on {job.get('account')} — {job.get('text') or job.get('error')}")
    # Every page Flow showed a problem on during this render — a first
    # "unusual activity" the retry got past included — beside the clips, for a
    # person to check: the client saves the page on every failed generation.
    KEEP.mkdir(parents=True, exist_ok=True)
    for shot in sorted(Path(Settings().output_dir).glob("debug_*.png"), key=lambda path: path.stat().st_mtime):
        if shot.stat().st_mtime >= started:
            kept = KEEP / f"{name}-PROBLEM-{shot.name.removeprefix('debug_')}"
            shutil.copyfile(shot, kept)
            print(f"  what Flow showed: {kept}")
    assert job["status"] == "completed", job
    assert not any(marker in (job.get("text") or "") for marker in DROPPED), job["text"]
    asset = job["assets"][0]["url"]
    source = Path(Settings().output_dir) / Path(asset).name
    data = source.read_bytes()
    assert data[4:8] == b"ftyp", f"{asset} is not an MP4"
    KEEP.mkdir(parents=True, exist_ok=True)
    kept = KEEP / f"{datetime.now(UTC):%Y%m%d-%H%M%S}-{name}.mp4"
    shutil.copyfile(source, kept)
    print(f"  saved {kept}")
    return job


def test_frames_start_only(live: TestClient) -> None:
    render(live, "frames-start", {"prompt": "The sky slowly brightens before dawn over a quiet field.", "image": picture("sunrise-start.png")})


def test_frames_start_and_end(live: TestClient) -> None:
    render(
        live,
        "frames-start-end",
        {
            "prompt": "Time-lapse sunrise: the sun rises from below the horizon into a warm sky.",
            "image": picture("sunrise-start.png"),
            "last_frame": picture("sunrise-end.png"),
        },
    )


def test_ingredients_three_references(live: TestClient) -> None:
    render(
        live,
        "ingredients",
        {
            "prompt": "Reference 1 is a red ball, reference 2 a blue box, reference 3 a yellow flower. "
            "On a white table, the red ball rolls in, bumps the blue box, and stops beside the yellow flower.",
            "images": [picture("red-ball.png"), picture("blue-box.png"), picture("yellow-flower.png")],
        },
    )
