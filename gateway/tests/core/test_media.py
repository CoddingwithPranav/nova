import base64
from pathlib import Path

import httpx
import pytest

from core.media import ImageInputError, resolve_image

PNG = b"\x89PNG\r\n\x1a\n" + b"payload"
JPEG = b"\xff\xd8\xff\xe0" + b"payload"


def test_files_reference_resolves_a_generated_asset(tmp_path: Path) -> None:
    # Lets a generated image be chained straight into a video request.
    (tmp_path / "cube.png").write_bytes(PNG)

    data, extension = resolve_image("/files/cube.png", tmp_path)

    assert data == PNG
    assert extension == ".png"


def test_files_reference_cannot_escape_the_output_directory(tmp_path: Path) -> None:
    secret = tmp_path.parent / "secret.png"
    secret.write_bytes(PNG)

    with pytest.raises(ImageInputError, match="No such generated file"):
        resolve_image("/files/../secret.png", tmp_path)


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (base64.b64encode(PNG).decode(), ".png"),
        ("data:image/png;base64," + base64.b64encode(JPEG).decode(), ".jpeg"),
    ],
)
def test_base64_and_data_uris_are_accepted(
    tmp_path: Path, value: str, expected: str
) -> None:
    # The declared type is ignored: a JPEG announced as PNG still resolves as JPEG.
    assert resolve_image(value, tmp_path)[1] == expected


def test_http_urls_are_fetched(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == "https://example.test/cube.png"
        return httpx.Response(200, content=PNG)

    real_client = httpx.Client

    def client(*args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_client(*args, **kwargs)

    monkeypatch.setattr(httpx, "Client", client)

    assert resolve_image("https://example.test/cube.png", tmp_path) == (PNG, ".png")


@pytest.mark.parametrize(
    ("value", "message"),
    [
        ("", "No image was supplied"),
        ("!!!not-base64!!!", "not valid base64"),
        (base64.b64encode(b"plain text").decode(), "not a PNG, JPEG"),
    ],
)
def test_bad_input_is_rejected(tmp_path: Path, value: str, message: str) -> None:
    with pytest.raises(ImageInputError, match=message):
        resolve_image(value, tmp_path)
