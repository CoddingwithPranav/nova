"""The OpenAI wire format, as much of it as a web-app wrapper can honour.

Fields an OpenAI client commonly sends but a consumer web app cannot act on -
`temperature`, `top_p`, `max_tokens`, `stop`, `seed`, `tools` - are accepted and
ignored rather than rejected, because rejecting them would break every SDK that
sets a default. They are listed in the docs so nobody expects them to work.
"""

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class ChatMessage(BaseModel):
    model_config = ConfigDict(extra="allow")

    role: str = "user"
    # A string, or OpenAI's list of content parts. Text parts are joined; an
    # image part is refused with a clear 400 rather than silently dropped.
    content: str | list[dict[str, Any]] | None = None
    name: str | None = None


class StreamOptions(BaseModel):
    include_usage: bool = False


class ChatCompletionRequest(BaseModel):
    model_config = ConfigDict(
        extra="allow",
        json_schema_extra={
            "examples": [
                {
                    "messages": [
                        {"role": "system", "content": "Answer in one sentence."},
                        {"role": "user", "content": "What is a famous blue bird?"},
                    ],
                },
                {
                    "conversation_id": "conv_0123456789abcdef0123456789abcdef",
                    "messages": [{"role": "user", "content": "And what does it eat?"}],
                    "stream": True,
                },
            ]
        },
    )

    model: str | None = Field(
        default=None,
        description=(
            "Optional. The provider is chosen by the URL, not by this field. "
            "ChatGPT and Google AI Mode: the web app picks its model, and "
            "this is only reported back."
        ),
    )
    messages: list[ChatMessage] = Field(min_length=1)
    stream: bool = False
    stream_options: StreamOptions | None = None
    n: int | None = Field(default=None, description="Only 1 is supported.")
    # Accepted for compatibility, ignored: the web apps expose no such controls.
    temperature: float | None = None
    top_p: float | None = None
    max_tokens: int | None = None
    max_completion_tokens: int | None = None
    stop: str | list[str] | None = None
    seed: int | None = None
    user: str | None = None

    # -- extensions --------------------------------------------------------
    conversation_id: str | None = Field(
        default=None,
        description=(
            "Continue a stored conversation (see /v1/conversations). Send only the "
            "new message(s); the gateway adds the history. Resending the full "
            "history is also fine - the stored part is recognised and not "
            "duplicated."
        ),
    )
    web_search: bool = Field(
        default=False,
        description="ChatGPT: ask for an answer from current web sources.",
    )
    image: bool = Field(
        default=False,
        description="ChatGPT: ask the provider to generate an image.",
    )
    account: str | None = Field(
        default=None,
        description=(
            "ChatGPT: pin one account (ids from this provider's "
            "/v1/accounts). Turns off the same-provider fallback."
        ),
    )


class ResponseMessage(BaseModel):
    role: Literal["assistant"] = "assistant"
    content: str
    refusal: str | None = None


class Choice(BaseModel):
    index: int = 0
    message: ResponseMessage
    finish_reason: str = "stop"
    logprobs: None = None


class Usage(BaseModel):
    prompt_tokens: int
    completion_tokens: int
    total_tokens: int
    estimated: bool = Field(
        default=True,
        description="The web apps report no token counts; these are ~4 chars/token.",
    )


class Link(BaseModel):
    text: str = ""
    href: str


class Image(BaseModel):
    url: str
    revised_prompt: str | None = None


class ChatCompletion(BaseModel):
    id: str
    object: Literal["chat.completion"] = "chat.completion"
    created: int
    model: str
    choices: list[Choice]
    usage: Usage
    system_fingerprint: None = None
    # -- extensions --------------------------------------------------------
    provider: str
    account: str | None = None
    conversation_id: str | None = None
    history_truncated: int = Field(
        default=0,
        description="Oldest stored turns left out so the prompt fits the composer.",
    )
    links: list[Link] = Field(default_factory=list)
    images: list[Image] = Field(default_factory=list)


class ModelCard(BaseModel):
    id: str
    object: Literal["model"] = "model"
    created: int = 0
    owned_by: str
    description: str
    context_chars: int


class ModelList(BaseModel):
    object: Literal["list"] = "list"
    data: list[ModelCard]


class ConversationCreate(BaseModel):
    model_config = ConfigDict(
        json_schema_extra={"example": {"system": "You are terse.", "title": "Birds"}}
    )

    model: str | None = None
    system: str | None = Field(default=None, max_length=32_000)
    title: str | None = Field(default=None, max_length=200)


class ConversationUpdate(BaseModel):
    model: str | None = None
    system: str | None = Field(default=None, max_length=32_000)
    title: str | None = Field(default=None, max_length=200)


class StoredMessage(BaseModel):
    role: str
    content: str
    provider: str | None = None
    account: str | None = None
    created: float


class Conversation(BaseModel):
    id: str
    object: Literal["conversation"] = "conversation"
    provider: str | None = None
    title: str | None = None
    model: str | None = None
    system: str | None = None
    created: float
    updated: float
    message_count: int = 0
    messages: list[StoredMessage] | None = None


class ConversationList(BaseModel):
    object: Literal["list"] = "list"
    data: list[Conversation]
    has_more: bool
    first_id: str | None = None
    last_id: str | None = None


class Deleted(BaseModel):
    id: str
    object: Literal["conversation.deleted"] = "conversation.deleted"
    deleted: bool
