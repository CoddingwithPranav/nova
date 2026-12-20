"""The chat providers, and how each one's OpenAI-style endpoint reaches its wrapper.

Every provider keeps its own prefix - `/chatgpt/v1` - and
each prefix is its own OpenAI-compatible API. There is deliberately no single
endpoint that picks a provider by model name: a caller chooses the provider by
choosing the base URL, and `model` only selects a variant *within* it.

Antigravity is not here on purpose: its wrapper serves a native, streaming
`/antigravity/v1/chat/completions` with images and tools, which this layer's
one-prompt-in / one-reply-out translation could only water down.

Every call goes to the wrapper's *own* route through its in-process ASGI client
(`ServiceRuntime.client`), exactly as the gateway's proxy does. That keeps each
wrapper's account pool, same-provider fallback, concurrency slots and error
mapping in charge - this module only translates one prompt in and one reply out.
"""

from dataclasses import dataclass, field
from typing import Any

import httpx

from .errors import OpenAIError, from_wrapper


@dataclass(frozen=True)
class Provider:
    slug: str
    display_name: str
    # Which wrapper route shape: an OpenAI-ish chat route or AI Mode's one-shot
    # search.
    kind: str
    # What the provider's composer takes, in characters of flattened prompt.
    max_prompt_chars: int
    # Reported as `model` when the caller names none.
    default_model: str
    # Models the caller may choose, mapped to the wrapper's own name. Empty
    # means the web app picks and any `model` is simply echoed back, as the
    # ChatGPT route always did.
    models: dict[str, str] = field(default_factory=dict)
    supports_web_search: bool = False
    supports_image: bool = False


PROVIDERS: dict[str, Provider] = {
    provider.slug: provider
    for provider in (
        Provider(
            "chatgpt", "ChatGPT", "chat", 32_000, "chatgpt-web",
            supports_web_search=True, supports_image=True,
        ),
    )
}

# For the keep-alive loop.
CHAT_SERVICES = tuple(PROVIDERS)


@dataclass
class Reply:
    text: str
    account: str | None
    links: list[dict[str, str]]
    images: list[dict[str, Any]]


def resolve_model(provider: Provider, model: str | None) -> tuple[str, str | None]:
    """(the `model` to report, the wrapper's own model name or None)."""
    if not provider.models:
        return (model or provider.default_model), None
    if not model:
        return provider.default_model, provider.models[provider.default_model]
    upstream = provider.models.get(model.strip().lower())
    if upstream is None:
        choices = sorted(set(provider.models.values()))
        raise OpenAIError(
            404,
            f"{provider.display_name} has no model {model!r}. Choose one of: "
            + ", ".join(choices),
            type="invalid_request_error",
            code="model_not_found",
            param="model",
        )
    return upstream, upstream


async def complete(
    runtime: Any,
    provider: Provider,
    prompt: str,
    *,
    upstream_model: str | None = None,
    web_search: bool = False,
    image: bool = False,
    account: str | None = None,
    api_key: str | None = None,
) -> Reply:
    """Send one flattened prompt to the provider's wrapper and read the reply."""
    if provider.kind == "chat":
        path = "/v1/chat/completions"
        payload: dict[str, Any] = {
            "messages": [{"role": "user", "content": prompt}],
            "web_search": web_search,
            "image": image,
        }
        if account:
            payload["account"] = account
    else:
        path = "/v1/search"
        payload = {"query": prompt}

    headers = {"X-Api-Key": api_key} if api_key else {}
    try:
        await runtime.start()
        response = await runtime.client.post(path, json=payload, headers=headers)
    except httpx.HTTPError as exc:
        raise OpenAIError(
            503, f"{provider.slug}: the wrapper is unavailable: {exc}",
            code="provider_unavailable", retry_after=30,
        ) from exc
    except OpenAIError:
        raise
    except Exception as exc:
        raise OpenAIError(
            503, f"{provider.slug}: the wrapper failed to start: {exc}",
            code="provider_unavailable", retry_after=30,
        ) from exc

    try:
        body = response.json()
    except ValueError:
        body = {"detail": response.text[:500]}
    if response.status_code >= 400:
        raise from_wrapper(provider.slug, response.status_code, body, response.headers)
    return _read(provider, body)


def _gateway_url(provider: Provider, url: str) -> str:
    """A wrapper's `/files/<name>` as the gateway serves it: `/<provider>/files/<name>`."""
    return f"/{provider.slug}{url}" if url.startswith("/files/") else url


def _read(provider: Provider, body: dict[str, Any]) -> Reply:
    if provider.kind == "chat":
        choices = body.get("choices") or [{}]
        text = ((choices[0] or {}).get("message") or {}).get("content") or ""
        return Reply(
            text=text,
            account=body.get("account"),
            links=list(body.get("links") or []),
            images=[
                {**image, "url": _gateway_url(provider, image["url"])}
                for image in body.get("images") or []
                if image.get("url")
            ],
        )
    return Reply(
        text=body.get("answer") or "",
        account=None,
        links=list(body.get("citations") or []),
        images=[],
    )


__all__ = ["CHAT_SERVICES", "PROVIDERS", "Provider", "Reply", "complete", "resolve_model"]
