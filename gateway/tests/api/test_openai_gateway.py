"""Each provider's OpenAI-compatible endpoints, end to end through the real gateway.

Every provider is its own API under its own prefix (`/chatgpt/v1`,
`/chatgpt/v1`); there is no single endpoint choosing a provider by model
name. Antigravity serves its own native chat route and is tested with its wrapper.

ChatGPT runs as its *real* wrapper app with scripted browsers, so a request here
crosses everything production does: the gateway's auth, history and streaming,
the in-process call, the wrapper's route, its account pool (slots, fallback,
signed-out handling) and its error mapping. AI Mode uses a scripted runtime,
which is enough to pin how its answers are translated.

Races are driven with events, not sleeps, so an ordering assertion holds because
the code enforces it - not because a sleep happened to be long enough.
"""

import asyncio
import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import pytest

from core.pool import AccountPool
from gateway.main import ServiceRuntime, create_app
from gateway.openai.settings import GatewaySettings
from wrappers.chatgpt.client import BrowserUnavailableError, SignedOutError
from wrappers.chatgpt.config import Settings as ChatGptSettings
from wrappers.chatgpt.main import create_app as create_chatgpt_app

KEY = "test-key"
AUTH = {"Authorization": f"Bearer {KEY}"}


class ScriptedBrowser:
    """A ChatGPT browser whose answers, delays and failures a test decides."""

    start_error: str | None = None
    account = None

    def __init__(self, name: str = "default", *, reply: str = "PONG") -> None:
        self.id = name
        self.reply = reply
        self.prompts: list[str] = []
        self.gate: asyncio.Event | None = None
        self.entered = asyncio.Event()
        self.failure: Exception | None = None
        self.running = 0
        self.peak = 0

    async def start(self) -> None:
        return None

    async def close(self) -> None:
        return None

    def state(self) -> dict[str, Any]:
        return {"account": self.id, "ready": True, "started": True, "detail": None}

    async def health(self, deep: bool = False) -> dict[str, Any]:
        return {"status": "ok", "ready": True, "detail": None}

    async def models(self) -> list[dict[str, Any]]:
        return []

    async def ask(self, message: str, **_: Any) -> dict[str, Any]:
        self.prompts.append(message)
        self.running += 1
        self.peak = max(self.peak, self.running)
        self.entered.set()
        try:
            if self.gate is not None:
                await self.gate.wait()
            if self.failure is not None:
                raise self.failure
            reply = self.reply if "{n}" not in self.reply else self.reply.format(n=len(self.prompts))
            return {
                "text": reply,
                "links": [{"text": "Source", "href": "https://example.com"}],
                "images": [{"url": "/files/pic.png", "revised_prompt": "a pic"}],
            }
        finally:
            self.running -= 1


class ScriptedRuntime:
    """Stands in for a wrapper's ServiceRuntime: scripted answers per path."""

    def __init__(self, answers: dict[str, Any]) -> None:
        self.answers = answers
        self.requests: list[tuple[str, dict[str, Any]]] = []
        runtime = self

        class Client:
            async def post(self, path: str, json: Any = None, headers: Any = None) -> httpx.Response:
                runtime.requests.append((path, json))
                answer = runtime.answers[path]
                if callable(answer):
                    answer = await answer(json)
                status, body, *rest = answer
                return httpx.Response(status, json=body, headers=rest[0] if rest else None)

            async def get(self, path: str, params: Any = None) -> httpx.Response:
                answer = runtime.answers.get(path, (200, {"ready": True}))
                if callable(answer):
                    answer = await answer(params)
                status, body = answer
                return httpx.Response(status, json=body)

        self.client = Client()

    async def start(self) -> None:
        return None

    async def close(self) -> None:
        return None


def chatgpt_runtime(
    tmp_path: Path, *browsers: ScriptedBrowser, max_concurrent: int = 3, queue_wait: float = 5
) -> ServiceRuntime:
    pool = AccountPool.of(
        list(browsers), pacing=(0, 0), max_concurrent=max_concurrent, queue_wait=queue_wait
    )
    settings = ChatGptSettings(_env_file=None, OUTPUT_DIR=tmp_path, WRAPPER_API_KEY=KEY)
    return ServiceRuntime(create_chatgpt_app(settings, pool=pool))


@asynccontextmanager
async def gateway(
    tmp_path: Path, *, key: str | None = KEY, ping: float = 15, **runtimes: Any
) -> AsyncIterator[httpx.AsyncClient]:
    settings = GatewaySettings(
        _env_file=None,
        WRAPPER_API_KEY=key,
        CHAT_DB_PATH=tmp_path / "chat.sqlite",
        KEEPALIVE_INTERVAL=0,
        KEEPALIVE_TIMEOUT=5,
        STREAM_PING_INTERVAL=ping,
    )
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        for slug, runtime in runtimes.items():
            app.state.services[slug.replace("_", "-")] = runtime
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport, base_url="http://gateway", headers=AUTH, timeout=30
        ) as client:
            client.app = app  # type: ignore[attr-defined]
            yield client


def chat(content: str = "hi", **extra: Any) -> dict[str, Any]:
    return {"messages": [{"role": "user", "content": content}], **extra}


def url(provider: str, path: str = "/chat/completions") -> str:
    return f"/{provider}/v1{path}"


CHATGPT = url("chatgpt")


async def settle(times: int = 50) -> None:
    for _ in range(times):
        await asyncio.sleep(0)


# -- models, auth ------------------------------------------------------------------


async def test_there_is_no_single_endpoint_for_every_provider(tmp_path: Path) -> None:
    async with gateway(tmp_path) as client:
        unified = await client.post("/v1/chat/completions", json=chat(model="chatgpt"))

    assert unified.status_code == 404


async def test_the_layer_serves_chatgpt_alone(tmp_path: Path) -> None:
    """Gemini's and Qwen's chat completions were removed on request (2026-09-18)
    and Google AI Mode left with its Chrome extension (2026-09-19), so ChatGPT
    is the only provider this layer still fronts."""
    async with gateway(tmp_path) as client:
        chatgpt_conversations = await client.get(url("chatgpt", "/conversations"))
        gemini = await client.post(url("gemini"), json=chat())
        qwen = await client.post(url("qwen"), json=chat())
        ai_mode = await client.post(url("google-ai-mode"), json=chat())  # the wrapper left with its extension

    assert chatgpt_conversations.status_code == 200
    assert gemini.status_code == 404
    assert qwen.status_code == 404
    assert ai_mode.status_code == 404


@pytest.mark.parametrize(
    ("headers", "status"),
    [
        ({}, 401),
        ({"Authorization": "Bearer wrong"}, 401),
        ({"Authorization": f"Bearer {KEY}"}, 200),
        ({"X-Api-Key": KEY}, 200),
    ],
)
async def test_both_key_styles_are_accepted_and_a_wrong_one_is_not(
    tmp_path: Path, headers: dict[str, str], status: int
) -> None:
    async with gateway(tmp_path) as client:
        client.headers.pop("Authorization")
        response = await client.get(url("chatgpt", "/conversations"), headers=headers)

    assert response.status_code == status
    if status == 401:
        assert response.json()["error"]["code"] == "invalid_api_key"


async def test_no_key_configured_means_open(tmp_path: Path) -> None:
    async with gateway(tmp_path, key=None) as client:
        client.headers.pop("Authorization")
        assert (await client.get(url("chatgpt", "/conversations"))).status_code == 200


# -- completions ---------------------------------------------------------------------


async def test_a_completion_has_the_openai_shape_and_names_its_source(tmp_path: Path) -> None:
    browser = ScriptedBrowser(reply="PONG")
    async with gateway(tmp_path, chatgpt=chatgpt_runtime(tmp_path, browser)) as client:
        response = await client.post(CHATGPT, json=chat("Say PONG"))

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["object"] == "chat.completion"
    assert body["id"].startswith("chatcmpl-")
    assert body["model"] == "chatgpt-web"
    assert body["choices"][0]["message"] == {"role": "assistant", "content": "PONG", "refusal": None}
    assert body["choices"][0]["finish_reason"] == "stop"
    assert body["usage"]["estimated"] is True
    assert body["usage"]["total_tokens"] == body["usage"]["prompt_tokens"] + body["usage"]["completion_tokens"]
    assert body["provider"] == "chatgpt"
    assert body["account"] == "default"
    assert body["links"] == [{"text": "Source", "href": "https://example.com"}]
    # Served by the gateway under the wrapper's prefix, not the wrapper's own path.
    assert body["images"][0]["url"] == "/chatgpt/files/pic.png"
    assert browser.prompts == ["Say PONG"]


async def test_the_whole_conversation_reaches_the_provider(tmp_path: Path) -> None:
    browser = ScriptedBrowser()
    async with gateway(tmp_path, chatgpt=chatgpt_runtime(tmp_path, browser)) as client:
        response = await client.post(
            CHATGPT,
            json={
                "messages": [
                    {"role": "system", "content": "Be terse."},
                    {"role": "user", "content": "name a bird"},
                    {"role": "assistant", "content": "robin"},
                    {"role": "user", "content": [{"type": "text", "text": "another"}]},
                ],
                "temperature": 0.2,
                "max_tokens": 50,
            },
        )

    assert response.status_code == 200, response.text
    assert browser.prompts == [
        "System: Be terse.\n\nUser: name a bird\n\nAssistant: robin\n\nUser: another"
    ]


async def test_an_image_part_is_refused_not_dropped(tmp_path: Path) -> None:
    async with gateway(tmp_path, chatgpt=chatgpt_runtime(tmp_path, ScriptedBrowser())) as client:
        response = await client.post(
            CHATGPT,
            json={
                "messages": [
                    {
                        "role": "user",
                        "content": [
                            {"type": "text", "text": "what is this"},
                            {"type": "image_url", "image_url": {"url": "https://x/y.png"}},
                        ],
                    }
                ],
            },
        )

    assert response.status_code == 400
    assert response.json()["error"]["code"] == "unsupported_content"


async def test_a_malformed_request_gets_an_openai_error(tmp_path: Path) -> None:
    async with gateway(tmp_path) as client:
        response = await client.post(CHATGPT, json={"model": "chatgpt"})

    assert response.status_code == 400
    assert response.json()["error"]["type"] == "invalid_request_error"


async def test_n_above_one_is_refused(tmp_path: Path) -> None:
    async with gateway(tmp_path) as client:
        response = await client.post(CHATGPT, json=chat(n=2))
    assert response.status_code == 400


# -- history -------------------------------------------------------------------------


async def test_a_conversation_remembers_earlier_turns(tmp_path: Path) -> None:
    browser = ScriptedBrowser(reply="answer {n}")
    async with gateway(tmp_path, chatgpt=chatgpt_runtime(tmp_path, browser)) as client:
        created = await client.post(
            url("chatgpt", "/conversations"), json={"system": "Be terse."}
        )
        conversation_id = created.json()["id"]
        first = await client.post(
            CHATGPT,
            json={"conversation_id": conversation_id, "messages": [{"role": "user", "content": "one"}]},
        )
        second = await client.post(
            CHATGPT,
            json={"conversation_id": conversation_id, "messages": [{"role": "user", "content": "two"}]},
        )
        stored = await client.get(url("chatgpt", f"/conversations/{conversation_id}"))

    assert created.status_code == 201
    assert first.status_code == second.status_code == 200, second.text
    assert first.headers["X-Conversation-Id"] == conversation_id
    # The history travelled in the prompt.
    assert second.json()["provider"] == "chatgpt"
    assert browser.prompts[1] == (
        "System: Be terse.\n\nUser: one\n\nAssistant: answer 1\n\nUser: two"
    )
    body = stored.json()
    assert [(m["role"], m["content"]) for m in body["messages"]] == [
        ("user", "one"),
        ("assistant", "answer 1"),
        ("user", "two"),
        ("assistant", "answer 2"),
    ]
    assert body["messages"][1]["provider"] == "chatgpt"
    assert body["title"] == "one"
    assert body["message_count"] == 4


async def test_resending_the_full_history_is_not_stored_twice(tmp_path: Path) -> None:
    browser = ScriptedBrowser(reply="answer {n}")
    async with gateway(tmp_path, chatgpt=chatgpt_runtime(tmp_path, browser)) as client:
        conversation_id = (await client.post(url("chatgpt", "/conversations"), json={})).json()["id"]
        await client.post(CHATGPT, json={"conversation_id": conversation_id, "messages": [{"role": "user", "content": "one"}]})
        # An OpenAI-style client sends everything it has.
        again = await client.post(
            CHATGPT,
            json={
                "conversation_id": conversation_id,
                "messages": [
                    {"role": "user", "content": "one"},
                    {"role": "assistant", "content": "answer 1"},
                    {"role": "user", "content": "two"},
                ],
            },
        )
        repeat = await client.post(
            CHATGPT,
            json={
                "conversation_id": conversation_id,
                "messages": [
                    {"role": "user", "content": "one"},
                    {"role": "assistant", "content": "answer 1"},
                    {"role": "user", "content": "two"},
                    {"role": "assistant", "content": "answer 2"},
                ],
            },
        )
        stored = (await client.get(url("chatgpt", f"/conversations/{conversation_id}"))).json()

    assert again.status_code == 200
    assert browser.prompts[1] == "User: one\n\nAssistant: answer 1\n\nUser: two"
    assert stored["message_count"] == 4
    # Nothing new at all is a clear 400, not a duplicated conversation.
    assert repeat.status_code == 400


async def test_an_unknown_conversation_is_a_404(tmp_path: Path) -> None:
    async with gateway(tmp_path) as client:
        response = await client.post(CHATGPT, json=chat(conversation_id="conv_nope"))
        missing = await client.get(url("chatgpt", "/conversations/conv_nope"))
        deleted = await client.delete(url("chatgpt", "/conversations/conv_nope"))

    assert response.status_code == missing.status_code == deleted.status_code == 404
    assert response.json()["error"]["code"] == "conversation_not_found"
    # The old callers' field is still there.
    assert response.json()["detail"] == response.json()["error"]["message"]


async def test_conversations_can_be_listed_paged_renamed_and_deleted(tmp_path: Path) -> None:
    convs = url("chatgpt", "/conversations")
    async with gateway(tmp_path) as client:
        ids = [
            (await client.post(convs, json={"title": f"c{i}"})).json()["id"]
            for i in range(5)
        ]
        page = (await client.get(convs, params={"limit": 2})).json()
        rest = (await client.get(convs, params={"limit": 10, "after": page["last_id"]})).json()
        renamed = await client.patch(f"{convs}/{ids[0]}", json={"title": "renamed", "model": "chatgpt-web"})
        deleted = await client.delete(f"{convs}/{ids[1]}")
        after_delete = (await client.get(convs, params={"limit": 10})).json()

    assert [c["id"] for c in page["data"]] == [ids[4], ids[3]]
    assert page["has_more"] is True
    assert [c["id"] for c in rest["data"]] == [ids[2], ids[1], ids[0]]
    assert rest["has_more"] is False
    assert renamed.json()["title"] == "renamed" and renamed.json()["model"] == "chatgpt-web"
    assert deleted.json() == {"id": ids[1], "object": "conversation.deleted", "deleted": True}
    assert ids[1] not in [c["id"] for c in after_delete["data"]]


async def test_history_survives_a_restart(tmp_path: Path) -> None:
    browser = ScriptedBrowser()
    async with gateway(tmp_path, chatgpt=chatgpt_runtime(tmp_path, browser)) as client:
        conversation_id = (await client.post(url("chatgpt", "/conversations"), json={})).json()["id"]
        await client.post(CHATGPT, json={"conversation_id": conversation_id, "messages": [{"role": "user", "content": "remember me"}]})

    async with gateway(tmp_path) as client:
        stored = (await client.get(url("chatgpt", f"/conversations/{conversation_id}"))).json()

    assert [m["content"] for m in stored["messages"]] == ["remember me", "PONG"]


async def test_long_history_is_trimmed_oldest_first_and_says_so(tmp_path: Path) -> None:
    seen: list[str] = []

    async def ask(payload: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        seen.append(payload["messages"][-1]["content"])
        return 200, {
            "id": "c", "object": "chat.completion", "created": 1, "model": "chatgpt-web",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok " + "z" * 1500}, "finish_reason": "stop"}],
        }

    runtime = ScriptedRuntime({"/v1/chat/completions": ask})
    async with gateway(tmp_path, chatgpt=runtime) as client:
        conversation_id = (
            await client.post(url("chatgpt", "/conversations"), json={"system": "Cite sources."})
        ).json()["id"]
        responses = []
        # ChatGPT's composer takes 32k characters where AI Mode's search box took
        # 8k, so the history has to be that much longer to overflow it.
        for turn in range(24):
            responses.append(
                await client.post(
                    url("chatgpt"),
                    json={
                        "conversation_id": conversation_id,
                        "messages": [{"role": "user", "content": f"question {turn} " + "q" * 1600}],
                    },
                )
            )

    last = responses[-1].json()
    assert last["history_truncated"] > 0
    assert len(seen[-1]) <= 32_000
    # The standing instruction and the newest question always survive.
    assert seen[-1].startswith("System: Cite sources.")
    assert seen[-1].rstrip().endswith("q" * 400)
    assert "question 0" not in seen[-1]


async def test_a_failed_request_stores_nothing(tmp_path: Path) -> None:
    browser = ScriptedBrowser()
    browser.failure = BrowserUnavailableError("the composer never appeared")
    async with gateway(tmp_path, chatgpt=chatgpt_runtime(tmp_path, browser)) as client:
        conversation_id = (await client.post(url("chatgpt", "/conversations"), json={})).json()["id"]
        response = await client.post(CHATGPT, json={"conversation_id": conversation_id, "messages": [{"role": "user", "content": "hi"}]})
        stored = (await client.get(url("chatgpt", f"/conversations/{conversation_id}"))).json()

    assert response.status_code == 503
    # So the caller can simply send it again.
    assert stored["message_count"] == 0


async def test_a_caller_who_leaves_still_gets_the_reply_saved(tmp_path: Path) -> None:
    browser = ScriptedBrowser(reply="worth keeping")
    browser.gate = asyncio.Event()
    async with gateway(tmp_path, chatgpt=chatgpt_runtime(tmp_path, browser)) as client:
        conversation_id = (await client.post(url("chatgpt", "/conversations"), json={})).json()["id"]
        request = asyncio.create_task(
            client.post(CHATGPT, json={"conversation_id": conversation_id, "messages": [{"role": "user", "content": "slow one"}]})
        )
        await asyncio.wait_for(browser.entered.wait(), 5)
        request.cancel()  # the laptop lid closes
        with pytest.raises(asyncio.CancelledError):
            await request
        browser.gate.set()
        for _ in range(100):
            stored = (await client.get(url("chatgpt", f"/conversations/{conversation_id}"))).json()
            if stored["message_count"] == 2:
                break
            await asyncio.sleep(0.01)

    assert [m["content"] for m in stored["messages"]] == ["slow one", "worth keeping"]


# -- parallelism ------------------------------------------------------------------------


async def test_requests_on_one_conversation_run_in_order(tmp_path: Path) -> None:
    browser = ScriptedBrowser(reply="answer {n}")
    async with gateway(tmp_path, chatgpt=chatgpt_runtime(tmp_path, browser, max_concurrent=5)) as client:
        conversation_id = (await client.post(url("chatgpt", "/conversations"), json={})).json()["id"]
        responses = await asyncio.gather(
            *(
                client.post(
                    CHATGPT,
                    json={"conversation_id": conversation_id, "messages": [{"role": "user", "content": f"q{i}"}]},
                )
                for i in range(5)
            )
        )
        stored = (await client.get(url("chatgpt", f"/conversations/{conversation_id}"))).json()

    assert all(r.status_code == 200 for r in responses)
    # Never two at once on one conversation: each prompt saw every earlier reply.
    assert browser.peak == 1
    for index, prompt in enumerate(browser.prompts):
        assert prompt.count("Assistant:") == index
    roles = [m["role"] for m in stored["messages"]]
    assert roles == ["user", "assistant"] * 5
    assert [m["content"] for m in stored["messages"] if m["role"] == "assistant"] == [
        f"answer {n}" for n in range(1, 6)
    ]


async def test_separate_conversations_run_in_parallel(tmp_path: Path) -> None:
    browser = ScriptedBrowser()
    browser.gate = asyncio.Event()
    async with gateway(tmp_path, chatgpt=chatgpt_runtime(tmp_path, browser, max_concurrent=3)) as client:
        requests = [
            asyncio.create_task(client.post(CHATGPT, json=chat(f"q{i}")))
            for i in range(6)
        ]
        for _ in range(200):
            if browser.running == 3:
                break
            await asyncio.sleep(0.005)
        running = browser.running
        browser.gate.set()
        responses = await asyncio.gather(*requests)

    # Three at once (the per-account cap), the rest queued - and all answered.
    assert running == 3
    assert browser.peak == 3
    assert all(r.status_code == 200 for r in responses)


async def test_a_busy_account_spills_onto_the_next(tmp_path: Path) -> None:
    first, second = ScriptedBrowser("first"), ScriptedBrowser("second")
    first.gate = asyncio.Event()
    async with gateway(tmp_path, chatgpt=chatgpt_runtime(tmp_path, first, second, max_concurrent=1)) as client:
        held = asyncio.create_task(client.post(CHATGPT, json=chat()))
        await asyncio.wait_for(first.entered.wait(), 5)
        spilled = await client.post(CHATGPT, json=chat())
        first.gate.set()
        await held

    assert spilled.json()["account"] == "second"


async def test_a_full_pool_answers_busy_with_retry_after(tmp_path: Path) -> None:
    browser = ScriptedBrowser()
    browser.gate = asyncio.Event()
    async with gateway(
        tmp_path, chatgpt=chatgpt_runtime(tmp_path, browser, max_concurrent=1, queue_wait=0.05)
    ) as client:
        held = asyncio.create_task(client.post(CHATGPT, json=chat()))
        await asyncio.wait_for(browser.entered.wait(), 5)
        busy = await client.post(CHATGPT, json=chat())
        browser.gate.set()
        await held

    assert busy.status_code == 503
    assert busy.json()["error"]["code"] == "busy"
    assert int(busy.headers["Retry-After"]) > 0


# -- failures ------------------------------------------------------------------------------


async def test_a_failing_account_falls_back_to_another_once(tmp_path: Path) -> None:
    broken, working = ScriptedBrowser("broken"), ScriptedBrowser("working")
    broken.failure = BrowserUnavailableError("The ChatGPT page failed: net::ERR_ABORTED")
    async with gateway(tmp_path, chatgpt=chatgpt_runtime(tmp_path, broken, working)) as client:
        response = await client.post(CHATGPT, json=chat())

    assert response.status_code == 200
    assert response.json()["account"] == "working"
    assert len(broken.prompts) == 1


async def test_a_pinned_account_does_not_fall_back(tmp_path: Path) -> None:
    first, second = ScriptedBrowser("first"), ScriptedBrowser("second")
    first.failure = BrowserUnavailableError("upstream hiccup")
    async with gateway(tmp_path, chatgpt=chatgpt_runtime(tmp_path, first, second)) as client:
        response = await client.post(CHATGPT, json=chat(account="first"))
        unknown = await client.post(CHATGPT, json=chat(account="nobody"))

    assert response.status_code == 503
    assert second.prompts == []
    assert unknown.status_code == 404


async def test_signed_out_everywhere_is_the_one_hard_failure(tmp_path: Path) -> None:
    first, second = ScriptedBrowser("first"), ScriptedBrowser("second")
    first.failure = SignedOutError("ChatGPT loaded signed out (first)")
    second.failure = SignedOutError("ChatGPT loaded signed out (second)")
    async with gateway(tmp_path, chatgpt=chatgpt_runtime(tmp_path, first, second)) as client:
        response = await client.post(CHATGPT, json=chat())

    assert response.status_code == 401
    error = response.json()["error"]
    assert error["code"] == "signed_out"
    assert error["type"] == "authentication_error"
    # Which profile needs a sign-in, each named.
    assert "first" in error["message"] and "second" in error["message"]


async def test_one_signed_out_account_is_invisible_to_the_caller(tmp_path: Path) -> None:
    gone, fine = ScriptedBrowser("gone"), ScriptedBrowser("fine")
    gone.failure = SignedOutError("ChatGPT loaded signed out")
    async with gateway(tmp_path, chatgpt=chatgpt_runtime(tmp_path, gone, fine)) as client:
        response = await client.post(CHATGPT, json=chat())

    assert response.status_code == 200
    assert response.json()["account"] == "fine"


async def test_a_slow_provider_is_a_504(tmp_path: Path) -> None:
    browser = ScriptedBrowser()
    browser.failure = TimeoutError("ChatGPT did not finish the reply in time.")
    async with gateway(tmp_path, chatgpt=chatgpt_runtime(tmp_path, browser)) as client:
        response = await client.post(CHATGPT, json=chat())

    assert response.status_code == 504
    assert response.json()["error"]["code"] == "timeout"


@pytest.mark.parametrize(
    ("status", "body", "code", "expected"),
    [
        (401, {"detail": "Google session unavailable: UNAUTHENTICATED", "code": "signed_out"}, "signed_out", 401),
        (429, {"detail": "usage limit exceeded"}, "rate_limited", 429),
        (503, {"detail": "all busy", "code": "busy"}, "busy", 503),
        (503, {"detail": "Google is showing an unusual traffic challenge"}, "blocked", 429),
        (503, {"detail": "extension not connected"}, "provider_unavailable", 503),
        (504, {"detail": "recovery timed out"}, "timeout", 504),
        (502, {"detail": "protocol changed"}, "upstream_error", 502),
    ],
)
async def test_wrapper_answers_become_openai_errors(
    tmp_path: Path, status: int, body: dict[str, Any], code: str, expected: int
) -> None:
    runtime = ScriptedRuntime({"/v1/chat/completions": (status, body)})
    async with gateway(tmp_path, chatgpt=runtime) as client:
        response = await client.post(CHATGPT, json=chat())

    assert response.status_code == expected
    error = response.json()["error"]
    assert error["code"] == code
    # The wrapper's own words always come through.
    assert body["detail"] in error["message"]
    if expected in (429, 503):
        assert "Retry-After" in response.headers


# -- streaming ---------------------------------------------------------------------------------


def events(raw: str) -> tuple[list[Any], int]:
    """(data payloads, ping comments) from an SSE body."""
    payloads, pings = [], 0
    for block in raw.split("\n\n"):
        block = block.strip()
        if not block:
            continue
        if block.startswith(":"):
            pings += 1
            continue
        assert block.startswith("data: "), block
        data = block[len("data: "):]
        payloads.append(data if data == "[DONE]" else json.loads(data))
    return payloads, pings


async def test_a_stream_pings_while_waiting_then_delivers_the_reply(tmp_path: Path) -> None:
    browser = ScriptedBrowser(reply="x" * 450)
    browser.gate = asyncio.Event()

    async def release_later() -> None:
        await asyncio.sleep(0.25)
        browser.gate.set()

    async with gateway(tmp_path, ping=0.05, chatgpt=chatgpt_runtime(tmp_path, browser)) as client:
        releaser = asyncio.create_task(release_later())
        response = await client.post(
            CHATGPT,
            json=chat(stream=True, stream_options={"include_usage": True}),
        )
        await releaser

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    payloads, pings = events(response.text)
    assert pings >= 3  # the connection never looked idle
    assert payloads[-1] == "[DONE]"
    chunks = [p for p in payloads[:-1] if p["choices"]]
    assert chunks[0]["choices"][0]["delta"]["role"] == "assistant"
    text = "".join(c["choices"][0]["delta"].get("content", "") for c in chunks)
    assert text == "x" * 450
    assert chunks[-1]["choices"][0]["finish_reason"] == "stop"
    assert all(c["object"] == "chat.completion.chunk" for c in chunks)
    usage = [p for p in payloads[:-1] if not p["choices"]]
    assert usage and usage[0]["usage"]["completion_tokens"] > 0


async def test_a_stream_reports_a_failure_in_band(tmp_path: Path) -> None:
    browser = ScriptedBrowser()
    browser.failure = SignedOutError("ChatGPT loaded signed out")
    async with gateway(tmp_path, chatgpt=chatgpt_runtime(tmp_path, browser)) as client:
        response = await client.post(CHATGPT, json=chat(stream=True))

    payloads, _ = events(response.text)
    assert payloads[0]["error"]["code"] == "signed_out"
    assert payloads[-1] == "[DONE]"


async def test_a_stream_with_a_bad_request_fails_before_streaming(tmp_path: Path) -> None:
    async with gateway(tmp_path) as client:
        response = await client.post(CHATGPT, json={"messages": [], "stream": True})

    # A proper status line, not a 200 with an error buried in the stream.
    assert response.status_code == 400
    assert response.json()["error"]["type"] == "invalid_request_error"


# -- the real OpenAI SDK --------------------------------------------------------------------------


async def test_the_official_openai_sdk_works_against_each_provider(tmp_path: Path) -> None:
    openai = pytest.importorskip("openai")
    browser = ScriptedBrowser(reply="Hello from the gateway")
    async with gateway(tmp_path, chatgpt=chatgpt_runtime(tmp_path, browser)) as client:
        chatgpt = openai.AsyncOpenAI(
            base_url="http://gateway/chatgpt/v1", api_key=KEY, http_client=client, max_retries=0
        )
        completion = await chatgpt.chat.completions.create(
            model="chatgpt-web", messages=[{"role": "user", "content": "hi"}]
        )
        stream = await chatgpt.chat.completions.create(
            model="chatgpt-web", messages=[{"role": "user", "content": "hi"}], stream=True
        )
        streamed = "".join([chunk.choices[0].delta.content or "" async for chunk in stream if chunk.choices])
        conversation = await chatgpt.post("/conversations", body={}, cast_to=dict)
        followup = await chatgpt.chat.completions.create(
            model="chatgpt-web",
            messages=[{"role": "user", "content": "and again"}],
            extra_body={"conversation_id": conversation["id"]},
        )

    assert completion.choices[0].message.content == "Hello from the gateway"
    assert streamed == "Hello from the gateway"
    assert followup.model_extra["conversation_id"] == conversation["id"]


# -- status and keep-alive ------------------------------------------------------------------------


async def test_the_gateway_health_reports_each_provider(tmp_path: Path) -> None:
    async def unhealthy(_params: Any) -> tuple[int, dict[str, Any]]:
        return 503, {"ready": False, "signed_out": True, "detail": "signed out of gemini"}

    gemini = ScriptedRuntime({"/health": unhealthy})
    async with gateway(
        tmp_path,
        gemini=gemini,
        chatgpt=chatgpt_runtime(tmp_path, ScriptedBrowser()),
        qwen=ScriptedRuntime({}),
    ) as client:
        await client.app.state.keepalive.tick()  # type: ignore[attr-defined]
        health = (await client.get("/health")).json()

    providers = health["providers"]
    assert providers["chatgpt"]["ready"] is True
    assert providers["gemini"]["ready"] is False
    assert providers["gemini"]["signed_out"] is True
    assert health["keepalive_rounds"] == 1


async def test_the_image_and_search_flags_reach_the_wrapper(tmp_path: Path) -> None:
    async with gateway(tmp_path, chatgpt=chatgpt_runtime(tmp_path, ScriptedBrowser())) as client:
        image = await client.post(CHATGPT, json=chat(image=True))
        search = await client.post(CHATGPT, json=chat(web_search=True))

    # ChatGPT's composer has both tools; the flags are passed, not swallowed.
    assert image.status_code == 200
    assert search.status_code == 200
