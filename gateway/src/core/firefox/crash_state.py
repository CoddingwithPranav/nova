"""Start a Firefox profile cleanly after a crashed start.

When a Firefox is killed while starting — the gateway stopped under it during
a deploy (nova, 2026-10-18) — the profile counts a crashed start in
`toolkit.startup.recent_crashes`. Past `toolkit.startup.max_resumed_crashes`
the next launch stops on "Firefox closed unexpectedly while starting … Safe
Mode": a dialog in the operator's sign-in window, and a headless warm-up that
waits on a dialog nobody can see. Both are cleared before every launch this
gateway makes; the user's own Firefox (a running one) is never touched.
"""

import re
from pathlib import Path

from .profiles import logger

NO_CRASH_PROMPT = 'user_pref("toolkit.startup.max_resumed_crashes", -1);\n'
_RECENT_CRASHES = re.compile(r'^user_pref\("toolkit\.startup\.recent_crashes",.*\n?', re.MULTILINE)


def clear_crash_state(profile_dir: Path | None, *, switch_prompt_off: bool = True) -> None:
    """Forget crashed starts and, unless told not to, switch the Safe Mode prompt off.

    `switch_prompt_off=False` for a provider's Playwright profile: Playwright
    sets that profile's preferences itself and a `user.js` there would
    override them, so only the crash count is reset. Never raises.
    """
    if profile_dir is None or not profile_dir.is_dir():
        return
    try:
        prefs = profile_dir / "prefs.js"
        if prefs.is_file():
            text = prefs.read_text(encoding="utf-8", errors="replace")
            cleared = _RECENT_CRASHES.sub("", text)
            if cleared != text:
                prefs.write_text(cleared, encoding="utf-8")
        if not switch_prompt_off:
            return
        user = profile_dir / "user.js"
        held = user.read_text(encoding="utf-8", errors="replace") if user.is_file() else ""
        if "toolkit.startup.max_resumed_crashes" not in held:
            with user.open("a", encoding="utf-8") as out:
                if held and not held.endswith("\n"):
                    out.write("\n")
                out.write(NO_CRASH_PROMPT)
    except OSError as exc:
        logger.debug(f"Could not clear the crash state of {profile_dir.name}: {exc}")
