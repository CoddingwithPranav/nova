"""Request and response bodies, so every route is documented in Swagger."""

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

ReasoningEffort = Literal["low", "medium", "high"]


class LoginRequest(BaseModel):
    project_id: str | None = Field(default=None, description="Pin a Google Cloud project; usually left empty.")
    open_browser: bool = Field(default=False, description="Open the consent page in the gateway host's browser.")

    model_config = ConfigDict(json_schema_extra={"example": {"open_browser": True}})


class LoginResponse(BaseModel):
    id: str
    status: Literal["pending", "success", "failed"]
    authorization_url: str
    expires_at: float
    account_id: str | None = None
    email: str | None = None
    error: str | None = None


class CallbackRequest(BaseModel):
    callback_url: str = Field(
        description="The full `http://localhost:51121/oauth-callback?code=...&state=...` URL Google redirected to."
    )


class AccountInfo(BaseModel):
    id: str
    email: str | None
    label: str | None
    enabled: bool
    is_default: bool
    added_at: float
    last_used: float
    project_id: str | None
    managed_project_id: str | None
    verification_required: bool
    verification_url: str | None
    account_ineligible: bool


class AccountList(BaseModel):
    data: list[AccountInfo]


class AccountUpdate(BaseModel):
    enabled: bool | None = None
    is_default: bool | None = None


class ReadinessEntry(BaseModel):
    id: str
    ready: bool
    cooldown_until: float | None = None
    quota: dict[str, Any] | None = None
    error: str | None = None


class Readiness(BaseModel):
    data: list[ReadinessEntry]
    recommended_account_id: str | None


class ModelCard(BaseModel):
    id: str
    object: str = "model"
    created: int = 0
    owned_by: str = "antigravity"
    name: str
    family: str
    reasoning: bool
    reasoning_efforts: list[ReasoningEffort]
    limit: dict[str, int]
    modalities: dict[str, list[str]]
    attachment: bool


class ModelList(BaseModel):
    object: str = "list"
    data: list[ModelCard]


class ImageUrl(BaseModel):
    url: str = Field(
        description="A `data:` URL, a `/files/...` reference from this gateway, or an http(s) link."
    )


class ContentPart(BaseModel):
    type: Literal["text", "image_url"]
    text: str | None = None
    image_url: ImageUrl | None = None


class ToolFunction(BaseModel):
    name: str
    arguments: str = "{}"


class ToolCall(BaseModel):
    id: str
    type: Literal["function"] = "function"
    function: ToolFunction


class ChatMessage(BaseModel):
    role: Literal["system", "developer", "user", "assistant", "tool"]
    content: str | list[ContentPart] | None = None
    name: str | None = None
    tool_call_id: str | None = None
    tool_calls: list[ToolCall] | None = None


class FunctionDefinition(BaseModel):
    name: str
    description: str | None = None
    parameters: dict[str, Any] | None = None


class Tool(BaseModel):
    type: Literal["function"] = "function"
    function: FunctionDefinition


class ChatCompletionRequest(BaseModel):
    model: str = Field(min_length=1, description="One of `GET /v1/models`; tier suffixes (`-low`/`-high`) also work.")
    messages: list[ChatMessage] = Field(min_length=1)
    stream: bool = False
    temperature: float | None = None
    top_p: float | None = None
    max_tokens: int | None = Field(default=None, ge=1)
    stop: str | list[str] | None = None
    web_search: bool = Field(default=False, description="Ground the answer with Google Search (Gemini models).")
    reasoning_effort: ReasoningEffort | None = Field(
        default=None, description="Thinking depth; the model's `reasoning_efforts` says which are allowed."
    )
    tools: list[Tool] | None = None
    tool_choice: Any | None = None
    user: str | None = Field(default=None, description="Session key; a conversation id keeps one trajectory.")
    conversation_id: str | None = Field(
        default=None,
        description="Optional: prepend this stored conversation's turns and save the exchange into it.",
    )

    model_config = ConfigDict(
        extra="allow",
        json_schema_extra={
            "example": {
                "model": "antigravity-gemini-3.5-flash",
                "messages": [{"role": "user", "content": "Say hello in five words."}],
                "stream": False,
            }
        },
    )


class ConversationCreate(BaseModel):
    model: str = Field(min_length=1)
    account_id: str | None = Field(
        default=None, description="Stored account id; defaults to the request's credential."
    )
    title: str | None = None


class ConversationUpdate(BaseModel):
    title: str | None = None
    account_id: str | None = None
    model: str | None = None


class TurnOptions(BaseModel):
    web_search: bool = False
    reasoning_effort: ReasoningEffort | None = None
    tools: list[Tool] | None = None


class MessageTurn(TurnOptions):
    content: str | list[ContentPart]


class ToolResultTurn(TurnOptions):
    name: str = Field(min_length=1)
    result: Any


class MediaUpload(BaseModel):
    name: str = "image"
    data_url: str = Field(description="`data:image/png;base64,...`")


class MediaRemote(BaseModel):
    url: str


class MediaInfo(BaseModel):
    id: str
    name: str
    mime_type: str
    size: int
    created_at: float
    url: str


class SceneIn(BaseModel):
    heading: str = Field(min_length=1, max_length=100)
    body: str = Field(min_length=1, max_length=400)
    accent: str = Field(pattern=r"^#[0-9a-fA-F]{6}$", description="Six-digit hex colour.")
    durationSeconds: float = Field(ge=1, le=10)




class Deleted(BaseModel):
    id: str
    deleted: bool = True


__all__ = [
    "AccountInfo", "AccountList", "AccountUpdate", "CallbackRequest", "ChatCompletionRequest", "ChatMessage",
    "ContentPart", "ConversationCreate", "ConversationUpdate", "Deleted", "LoginRequest", "LoginResponse",
    "MediaInfo", "MediaRemote", "MediaUpload", "MessageTurn", "ModelCard", "ModelList", "Readiness",
    "ReasoningEffort", "Tool", "ToolCall", "ToolResultTurn", "TurnOptions",
]
