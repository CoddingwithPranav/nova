"""One OpenAI-compatible API in front of every chat wrapper.

`/v1/chat/completions`, `/v1/models` and `/v1/conversations` speak the OpenAI
wire format, so any OpenAI SDK works by pointing `base_url` at the gateway and
choosing a `model` - `chatgpt`. Behind it, each request is one call to the wrapper's own route,
in-process, so the wrappers keep their pools, retries and error mapping.

What this layer adds on top: server-side chat history (`conversation_id`), SSE
streaming that survives long replies through a tunnel, OpenAI-shaped errors that
tell a signed-out account from a transient failure, and the keep-alive loop.
"""

from .keepalive import KeepAlive
from .routes import router

__all__ = ["KeepAlive", "router"]
