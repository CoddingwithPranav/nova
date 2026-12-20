"""Nova Browser: a stock Firefox, stripped of what the gateway never uses, driven over WebDriver BiDi.

No Playwright and no patched browser - the build Google already accepts, with
Playwright's method names so a wrapper moves across by changing its launcher.
"""

from .context import NovaContext, launch_persistent_context, nova_binary

BrowserContext = NovaContext  # the name the wrappers type their context with
from .errors import Error, NovaError, NovaTimeoutError, TimeoutError  # noqa: A004
from .page import Locator, Page

__all__ = [
    "BrowserContext", "Error", "Locator", "NovaContext", "NovaError", "NovaTimeoutError", "Page", "TimeoutError",
    "launch_persistent_context", "nova_binary",
]
