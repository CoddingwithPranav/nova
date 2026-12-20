"""Locate this machine's Firefox profiles and read cookies out of them.

`browser_cookie3`'s own Firefox discovery only probes `~/.mozilla/firefox`, the
snap path, and the flatpak path. Firefox also supports the XDG layout
(`~/.config/mozilla/firefox`), where discovery fails outright with
`Could not find Firefox profile directory`. Pointing `browser_cookie3` at an
explicit `cookies.sqlite` works fine, so this module does the profile lookup
itself and hands over the path.

Shared by every wrapper that reuses a signed-in browser session, so it stays
domain-agnostic: callers name the domain and the cookie that proves a login.
"""

import configparser
import os
from dataclasses import dataclass
from pathlib import Path

from gemini_webapi import logger

PROFILE_DIR_ENV = "FIREFOX_PROFILE_DIR"
# Extra roots holding *imported* profiles, colon-separated: every directory
# under one of them that has a `cookies.sqlite` is an account. This is how the
# gateway finds sessions on a server that has no Firefox of its own - the lab
# imports them under one root and nothing else has to be configured.
PROFILE_ROOTS_ENV = "FIREFOX_PROFILE_ROOTS"

# Ordered by preference. The XDG location comes first because a profile there is
# only present when the user's Firefox actually uses it.
FIREFOX_ROOTS = (
    Path.home() / ".config" / "mozilla" / "firefox",
    Path.home() / ".mozilla" / "firefox",
    Path.home() / "snap" / "firefox" / "common" / ".mozilla" / "firefox",
    Path.home() / ".var" / "app" / "org.mozilla.firefox" / ".mozilla" / "firefox",
)


@dataclass(frozen=True)
class FirefoxCookies:
    """Cookies for one domain, read from one Firefox profile."""

    values: dict[str, str]
    profile_path: Path

    @property
    def source(self) -> str:
        return f"firefox:{self.profile_path.parent}"

    def get(self, name: str) -> str | None:
        return self.values.get(name)


def _cookie_file(candidate: Path) -> Path | None:
    """Resolve a profile directory (or a cookies.sqlite path) to a cookie file."""
    if candidate.is_file() and candidate.name == "cookies.sqlite":
        return candidate
    cookies = candidate / "cookies.sqlite"
    return cookies if cookies.is_file() else None


def _profiles_from_ini(root: Path) -> list[Path]:
    """Read `profiles.ini` and return its profile directories, default first."""
    ini_path = root / "profiles.ini"
    if not ini_path.is_file():
        return []

    parser = configparser.ConfigParser()
    try:
        parser.read(ini_path)
    except configparser.Error as exc:
        logger.warning(f"Ignoring unreadable {ini_path}: {exc}")
        return []

    def resolve(raw_path: str, is_relative: bool) -> Path:
        path = Path(raw_path)
        return root / path if is_relative or not path.is_absolute() else path

    preferred: list[Path] = []
    default_flagged: list[Path] = []
    others: list[Path] = []

    # `[InstallXXXX] Default=` names the profile the running Firefox opens, which
    # beats the legacy `Default=1` flag when both are present.
    install_defaults = {
        parser[section]["Default"]
        for section in parser.sections()
        if section.startswith("Install") and parser[section].get("Default")
    }

    for section in parser.sections():
        if not section.startswith("Profile"):
            continue
        raw_path = parser[section].get("Path")
        if not raw_path:
            continue
        path = resolve(raw_path, parser[section].get("IsRelative", "1") == "1")
        if raw_path in install_defaults:
            preferred.append(path)
        elif parser[section].get("Default") == "1":
            default_flagged.append(path)
        else:
            others.append(path)

    return [*preferred, *default_flagged, *others]


def profile_names() -> dict[Path, str]:
    """Map each profile directory to the `Name=` Firefox knows it by.

    The name is what `firefox -P <name>` takes, and it is not derivable from the
    directory: Mozilla's `<hash>.<name>` convention is a convention, not a rule.
    """
    names: dict[Path, str] = {}
    for root in FIREFOX_ROOTS:
        ini_path = root / "profiles.ini"
        if not ini_path.is_file():
            continue
        parser = configparser.ConfigParser()
        try:
            parser.read(ini_path)
        except configparser.Error as exc:
            logger.warning(f"Ignoring unreadable {ini_path}: {exc}")
            continue
        for section in parser.sections():
            if not section.startswith("Profile"):
                continue
            raw_path = parser[section].get("Path")
            name = parser[section].get("Name")
            if not raw_path or not name:
                continue
            path = Path(raw_path)
            if parser[section].get("IsRelative", "1") == "1" or not path.is_absolute():
                path = root / path
            names[path] = name
    return names


def _unlisted_profiles(root: Path) -> list[Path]:
    """Profile directories on disk that `profiles.ini` does not mention.

    Firefox drops a profile from `profiles.ini` when it is removed through the
    profile manager, but leaves the directory - cookies and all - on disk. Such a
    profile is still a perfectly good signed-in session and is invisible to
    `_profiles_from_ini`, which is how a live second account went unusable.

    Freshest first, because the profile touched most recently is the one the user
    is most likely to have just signed in with.
    """
    if not root.is_dir():
        return []
    listed = {path.resolve() for path in _profiles_from_ini(root)}
    found: list[tuple[float, Path]] = []
    for child in root.iterdir():
        cookies = child / "cookies.sqlite"
        if not child.is_dir() or not cookies.is_file():
            continue
        if child.resolve() in listed:
            continue
        try:
            found.append((cookies.stat().st_mtime, child))
        except OSError as exc:  # a profile being written, or no permission
            logger.debug(f"Skipping unlisted profile {child}: {exc}")
    return [path for _, path in sorted(found, key=lambda item: -item[0])]


def imported_profile_roots() -> list[Path]:
    """Roots named by `FIREFOX_PROFILE_ROOTS`, in order, blank entries dropped."""
    raw = os.getenv(PROFILE_ROOTS_ENV, "")
    return [Path(part).expanduser() for part in raw.split(":") if part.strip()]


def _imported_profiles(root: Path) -> list[Path]:
    """Every profile directory under an imported root, by name.

    Ordered by name rather than freshness: these were placed deliberately, and a
    wrapper that pins "the first profile" must not swap accounts because one of
    them was re-imported.
    """
    if not root.is_dir():
        return []
    return sorted(
        child for child in root.iterdir() if child.is_dir() and (child / "cookies.sqlite").is_file()
    )


def discover_firefox_profiles(*, include_unlisted: bool = False) -> list[Path]:
    """Return candidate `cookies.sqlite` paths in priority order.

    `include_unlisted` also returns profile directories that exist on disk but are
    absent from `profiles.ini`. They are appended **after** the listed ones and the
    flag is off by default, so every existing caller keeps choosing exactly the
    profile it chooses today - a wrapper that picks "the first signed-in profile"
    must not start picking a different account because a stale directory was found.
    """
    # An explicit override is exclusive: falling back to some other profile would
    # silently use a different account than the one the user named.
    if override := os.getenv(PROFILE_DIR_ENV):
        candidates = [Path(override).expanduser()]
    else:
        # Imported roots first: on a server they are the only profiles there are,
        # and on a desktop an operator who imported one meant it to win.
        candidates = [
            profile for root in imported_profile_roots() for profile in _imported_profiles(root)
        ]
        candidates += [
            profile for root in FIREFOX_ROOTS for profile in _profiles_from_ini(root)
        ]
        if include_unlisted:
            candidates += [
                profile for root in FIREFOX_ROOTS for profile in _unlisted_profiles(root)
            ]

    cookie_files: list[Path] = []
    for candidate in candidates:
        cookie_file = _cookie_file(candidate)
        if cookie_file and cookie_file not in cookie_files:
            cookie_files.append(cookie_file)
    return cookie_files


def load_cookies(domain: str, required: str, *, warn: bool = True) -> FirefoxCookies | None:
    """Return the first Firefox profile holding a signed-in session for `domain`.

    `required` names the cookie that proves a login, so a profile that merely
    visited the site is skipped. Returns `None` when no profile qualifies;
    callers report that as a setup problem rather than a crash. Cookie values are
    never logged.

    Set `warn=False` when probing several candidate cookies in turn, so the
    misses stay at debug level instead of reporting a problem that is not one.
    """
    try:
        import browser_cookie3 as bc3
    except ImportError:
        logger.warning(
            "browser-cookie3 is not installed. Reinstall the project with the "
            "[browser] extra to read sessions from Firefox."
        )
        return None

    candidates = discover_firefox_profiles()
    if not candidates:
        (logger.warning if warn else logger.debug)(
            "No Firefox profile found. Looked in "
            f"{', '.join(str(root) for root in FIREFOX_ROOTS)}. "
            f"Set {PROFILE_DIR_ENV} to the profile directory holding cookies.sqlite."
        )
        return None

    for cookie_file in candidates:
        try:
            jar = bc3.firefox(cookie_file=str(cookie_file), domain_name=domain)
        except (bc3.BrowserCookieError, PermissionError, OSError) as exc:
            logger.debug(f"Skipping Firefox profile {cookie_file.parent}: {exc}")
            continue

        values = {cookie.name: cookie.value for cookie in jar if not cookie.is_expired()}
        if values.get(required):
            logger.info(f"Loaded {domain} cookies from Firefox profile {cookie_file.parent}.")
            return FirefoxCookies(values=values, profile_path=cookie_file)
        logger.debug(f"Firefox profile {cookie_file.parent} has no {required} cookie.")

    (logger.warning if warn else logger.debug)(
        f"No signed-in {domain} session in any Firefox profile "
        f"({len(candidates)} checked). Sign in to {domain} in Firefox."
    )
    return None
