"""Flow's reads over plain HTTP, against replies captured live on 2026-10-31.

Project id, signatures, image links and account ids are scrubbed; the shapes are Flow's.
"""

from pathlib import Path

import httpx
import pytest

from wrappers.flow import direct

FIXTURES = Path(__file__).parent / "fixtures" / "flow_rpc"
PROJECT = "00000000-0000-4000-8000-000000000001"
PAGE = (
    '<script>window.WIZ_global_data = {"cfb2h":"boq_labs-ai-sandbox-frontend_20261030.00_p2",'
    '"FdrFJe":"-1637663575709727619","SNlM0e":"AFfZSpTEST:1793464000000","qwAQke":"AiSandboxAngularFrontend"};</script>'
)


def body(name: str) -> str:
    return (FIXTURES / name).read_text()


def test_the_page_carries_every_token() -> None:
    tokens = direct.page_tokens(PAGE, now=1.0)

    assert (tokens.at, tokens.sid, tokens.bl) == (
        "AFfZSpTEST:1793464000000", "-1637663575709727619", "boq_labs-ai-sandbox-frontend_20261030.00_p2")


def test_a_page_without_tokens_is_a_sign_out() -> None:
    with pytest.raises(direct.SignedOutError, match="SNlM0e|at"):
        direct.page_tokens("<html>Sign in</html>")


def test_credits_is_the_first_number() -> None:
    assert direct.parse_credits(direct.payload(body("read_nzlxg.txt"), "nzlxg")) == 795


def test_workflows_name_their_media() -> None:
    flows = direct.parse_workflows(direct.payload(body("read_Zzl0ze.txt"), "Zzl0ze"))

    assert len(flows) == 9
    assert flows[2].media_id == "b0f92920-bc26-40ba-b187-da7e1384ef93"
    assert flows[2].title == "Red apple on table"


def test_a_media_reply_gives_its_urls() -> None:
    urls = direct.media_urls(direct.payload(body("read_as29s.txt"), "as29s"))

    assert urls and all(u.startswith("https://") for u in urls)
    assert not any("\\u0026" in u for u in urls)


def test_a_reply_without_the_frame_is_an_error() -> None:
    with pytest.raises(direct.DirectError, match="nzlxg"):
        direct.payload(body("read_as29s.txt"), "nzlxg")


async def test_a_refused_call_rereads_the_page_once() -> None:
    pages, posts = [], []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            pages.append(request.url.path)
            return httpx.Response(200, text=PAGE)
        posts.append(dict(request.url.params))
        if len(posts) == 1:
            return httpx.Response(400, text="stale")
        return httpx.Response(200, text=body("read_nzlxg.txt"))

    flow = direct.FlowDirect(httpx.AsyncClient(transport=httpx.MockTransport(handler)), PROJECT)

    assert await flow.credits() == 795
    assert pages == [f"/project/{PROJECT}"] * 2
    assert [p["rpcids"] for p in posts] == ["nzlxg", "nzlxg"]
    assert posts[1]["f.sid"] == "-1637663575709727619"
    await flow.aclose()


async def test_a_newer_google_login_in_a_response_is_handed_back() -> None:
    """Kept only in the HTTP client, a rotated login would leave the profile's copy refused."""
    handed: list[list[dict]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            return httpx.Response(200, text=PAGE, headers={
                "set-cookie": "__Secure-1PSIDTS=newer; Domain=.google.com; Path=/; Secure"})
        return httpx.Response(200, text=body("read_nzlxg.txt"))

    async def keep(cookies: list[dict]) -> None:
        handed.append(cookies)

    http = httpx.AsyncClient(transport=httpx.MockTransport(handler), base_url="https://flow.google.com")
    http.cookies.set("__Secure-1PSIDTS", "older", domain=".google.com", path="/")
    flow = direct.FlowDirect(http, PROJECT, on_new_login=keep)

    assert await flow.credits() == 795
    assert len(handed) == 1  # once: the second response carried the same login
    assert {c["name"]: c["value"] for c in handed[0]}["__Secure-1PSIDTS"] == "newer"
    await flow.aclose()


async def test_an_unchanged_login_is_not_written_back() -> None:
    handed: list[list[dict]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text=PAGE if request.method == "GET" else body("read_nzlxg.txt"))

    async def keep(cookies: list[dict]) -> None:
        handed.append(cookies)

    http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    http.cookies.set("__Secure-1PSIDTS", "same", domain=".google.com", path="/")
    flow = direct.FlowDirect(http, PROJECT, on_new_login=keep)
    await flow.credits()
    assert handed == []
    await flow.aclose()
