from dataclasses import dataclass

from fastapi import FastAPI

from wrappers.antigravity.main import app as antigravity_app
from wrappers.chatgpt.main import app as chatgpt_app
from wrappers.facebook.main import app as facebook_app
from wrappers.flow.main import app as flow_app
from wrappers.gemini.main import app as gemini_app
from wrappers.qwen.main import app as qwen_app
from wrappers.tiktok_ads.main import app as tiktok_ads_app
from wrappers.youtube.main import app as youtube_app


@dataclass(frozen=True)
class Service:
    slug: str
    display_name: str
    app: FastAPI
    # Whether this wrapper's credential comes from the user's own Firefox profile.
    # Those are the ones that can be recovered by opening a browser tab; the rest
    # sign in inside their own persistent Playwright profile, which the gateway
    # holds locked and must never open a second process against.
    firefox_backed: bool = False
    # Mounted straight into the gateway instead of proxied through the in-process
    # HTTP client, which buffers whole responses: a wrapper that streams SSE
    # (Antigravity's chat) has to be reached as ASGI to stream at all.
    mounted: bool = False


SERVICES = (
    # Token-based (Google OAuth), not browser-backed: nothing to warm up.
    Service(
        "antigravity",
        "Antigravity",
        antigravity_app,
        mounted=True,
    ),
    Service(
        "gemini",
        "Gemini",
        gemini_app,
        firefox_backed=True,
    ),
    Service(
        "chatgpt",
        "ChatGPT",
        chatgpt_app,
    ),
    Service(
        "flow",
        "Flow",
        flow_app,
        firefox_backed=True,
    ),
    Service(
        "qwen",
        "Qwen",
        qwen_app,
    ),
    # Single-account, Firefox-cookie-sourced, same shape as Qwen. Composer
    # automation is not written yet - see wrappers/tiktok_ads/client.py.
    Service(
        "tiktok-ads",
        "TikTok Ads Creative Studio",
        tiktok_ads_app,
    ),
    # Rides the Google session Flow and Gemini use; its browser starts on the
    # first request, never at boot - most of the day nothing is being posted.
    Service(
        "youtube",
        "YouTube Studio",
        youtube_app,
    ),
    # Signed in inside a profile a Google account already lives in.
    Service(
        "facebook",
        "Meta Business Suite",
        facebook_app,
    ),
)

SERVICE_BY_SLUG = {service.slug: service for service in SERVICES}

FIREFOX_BACKED = tuple(service.slug for service in SERVICES if service.firefox_backed)

MOUNTED = tuple(service for service in SERVICES if service.mounted)
