"""Wire constants of the Antigravity CLI (see `@cortexkit/antigravity-auth-core`).

The OAuth client belongs to Google's Antigravity app, so it is not shipped here:
set ANTIGRAVITY_CLIENT_ID and ANTIGRAVITY_CLIENT_SECRET in the gateway's .env.
"""

import os
import platform

CLIENT_ID = os.environ.get("ANTIGRAVITY_CLIENT_ID", "")
CLIENT_SECRET = os.environ.get("ANTIGRAVITY_CLIENT_SECRET", "")
SCOPES = (
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
    "https://www.googleapis.com/auth/cclog",
    "https://www.googleapis.com/auth/experimentsandconfigs",
)
REDIRECT_URI = "http://localhost:51121/oauth-callback"
AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
USERINFO_URL = "https://www.googleapis.com/oauth2/v1/userinfo?alt=json"
# The token exchange is made by the Node OAuth client the CLI embeds.
TOKEN_EXCHANGE_USER_AGENT = "google-api-nodejs-client/9.15.1"

ENDPOINT_DAILY = "https://daily-cloudcode-pa.googleapis.com"
ENDPOINT_PROD = "https://cloudcode-pa.googleapis.com"
# Fallback order: daily first, as the CLI probes it, then production.
ENDPOINTS = (ENDPOINT_DAILY, ENDPOINT_PROD)
# Used when Google returns no managed project (business / workspace accounts).
DEFAULT_PROJECT_ID = "rising-fact-p41fc"
DEFAULT_TIER_ID = "free-tier"

AGY_CLI_VERSION = "1.1.24"
AGY_CLI_CHANGE_LIST = "974782877"
# The store keys every session on this name; the CLI uses the workspace URI.
WORKSPACE_URI = "upfront-antigravity-server"

# `request` keys in the order the CLI serialises them.
REQUEST_FIELD_ORDER = (
    "contents",
    "systemInstruction",
    "tools",
    "toolConfig",
    "labels",
    "generationConfig",
    "sessionId",
)

MODEL_ENUM_BY_WIRE_MODEL = {
    "gemini-3.5-flash-extra-low": "MODEL_PLACEHOLDER_M187",
    "gemini-3.5-flash-low": "MODEL_PLACEHOLDER_M20",
    "gemini-3-flash-agent": "MODEL_PLACEHOLDER_M84",
    "gemini-3.6-flash-low": "MODEL_PLACEHOLDER_M73",
    "gemini-3.6-flash-medium": "MODEL_PLACEHOLDER_M72",
    "gemini-3.6-flash-high": "MODEL_PLACEHOLDER_M71",
    "gemini-3.7-flash-low": "MODEL_PLACEHOLDER_M300",
    "gemini-3.7-flash-medium": "MODEL_PLACEHOLDER_M299",
    "gemini-3.7-flash-high": "MODEL_PLACEHOLDER_M298",
    "gemini-3.8-flash-low": "MODEL_PLACEHOLDER_M320",
    "gemini-3.8-flash-medium": "MODEL_PLACEHOLDER_M319",
    "gemini-3.8-flash-high": "MODEL_PLACEHOLDER_M318",
    "gemini-3.1-pro-low": "MODEL_PLACEHOLDER_M36",
    "gemini-pro-agent": "MODEL_PLACEHOLDER_M16",
    "claude-sonnet-4-6": "MODEL_PLACEHOLDER_M35",
    "claude-opus-4-6-thinking": "MODEL_PLACEHOLDER_M26",
    "gemini-3.1-flash-image": "MODEL_PLACEHOLDER_M21",
    "gpt-oss-120b-medium": "MODEL_OPENAI_GPT_OSS_120B_MEDIUM",
}


def _os_type() -> str:
    system = platform.system().lower()
    return {"windows": "windows", "darwin": "darwin", "linux": "linux"}.get(system, system or "unknown")


def _arch() -> str:
    machine = platform.machine().lower()
    return {
        "x86_64": "amd64", "amd64": "amd64", "i386": "386", "i686": "386",
        "aarch64": "arm64", "arm64": "arm64",
    }.get(machine, machine or "unknown")


def user_agent(version: str = AGY_CLI_VERSION, auth_method: str = "consumer") -> str:
    """The CLI's content-request identity, captured with mitmproxy."""
    change_list = f"; cl={AGY_CLI_CHANGE_LIST}" if version == AGY_CLI_VERSION else ""
    return (
        f"antigravity/cli/{version} (aidev_client; os_type={_os_type()}; "
        f"arch={_arch()}{change_list}; auth_method={auth_method})"
    )


def load_code_assist_metadata() -> dict[str, str]:
    return {"ideType": "ANTIGRAVITY"}


__all__ = [
    "AGY_CLI_CHANGE_LIST", "AGY_CLI_VERSION", "AUTH_URL", "CLIENT_ID", "CLIENT_SECRET",
    "DEFAULT_PROJECT_ID", "DEFAULT_TIER_ID", "ENDPOINTS", "ENDPOINT_DAILY", "ENDPOINT_PROD",
    "MODEL_ENUM_BY_WIRE_MODEL", "REDIRECT_URI", "REQUEST_FIELD_ORDER", "SCOPES",
    "TOKEN_EXCHANGE_USER_AGENT", "TOKEN_URL", "USERINFO_URL", "WORKSPACE_URI",
    "load_code_assist_metadata", "user_agent",
]
