#!/usr/bin/env python3
"""Move signed-in Firefox sessions between machines as one encrypted bundle.

The desktop half of `core.bundle`, for an operator who has this checkout on
both machines: `export` snapshots every local Firefox profile holding a Flow,
Gemini, ChatGPT or Qwen session and gpg-encrypts the bundle; `import` decrypts
one and merges it into the gateway's imported-profile root. The gateway reads
that root through `FIREFOX_PROFILE_ROOTS`, so nothing in `.env` changes.

The lab's dashboard does the same without this checkout: its Settings → Gateway
page shows a one-liner that downloads a stdlib exporter and uploads over HTTPS.
"""

from __future__ import annotations

import argparse
import getpass
import os
import subprocess
import sys
import tempfile
from datetime import UTC, datetime
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[1]
SRC_ROOT = PROJECT_ROOT / "src"
if str(SRC_ROOT) not in sys.path:
    sys.path.insert(0, str(SRC_ROOT))

from core.bundle import (
    BundleError,
    account_id_for,
    detect_providers,
    install_bundle,
    write_bundle,
)


def discover_profiles() -> list[tuple[str, Path]]:
    """`(id, profile_dir)` for every local profile holding a provider session."""
    from core.firefox import discover_firefox_profiles

    profiles: list[tuple[str, Path]] = []
    seen: set[str] = set()
    for cookie_file in discover_firefox_profiles(include_unlisted=True):
        profile_dir = cookie_file.parent
        providers = detect_providers(profile_dir)
        if not providers:
            continue
        base = account_id_for(profile_dir)
        account_id, suffix = base, 2
        while account_id in seen:
            account_id, suffix = f"{base}-{suffix}", suffix + 1
        seen.add(account_id)
        print(f"  {account_id}: {', '.join(providers)}  ({profile_dir})")
        profiles.append((account_id, profile_dir))
    return profiles


def run_gpg(source: Path, destination: Path, passphrase: str, *, decrypt: bool) -> None:
    command = [
        "gpg",
        "--batch",
        "--yes",
        "--no-symkey-cache",
        "--pinentry-mode",
        "loopback",
        "--passphrase-fd",
        "0",
        "--output",
        str(destination),
    ]
    command += ["--decrypt", str(source)] if decrypt else ["--symmetric", "--cipher-algo", "AES256", str(source)]
    try:
        subprocess.run(command, input=passphrase.encode(), check=True, capture_output=True)
    except FileNotFoundError as exc:
        raise BundleError("gpg is not installed") from exc
    except subprocess.CalledProcessError as exc:
        raise BundleError(f"gpg failed: {exc.stderr.decode(errors='replace').strip()}") from exc
    destination.chmod(0o600)


def prompt_passphrase(*, confirm: bool) -> str:
    passphrase = getpass.getpass("Bundle passphrase: ")
    if len(passphrase) < 12:
        raise BundleError("Use a bundle passphrase of at least 12 characters")
    if confirm and passphrase != getpass.getpass("Confirm passphrase: "):
        raise BundleError("The passphrases did not match")
    return passphrase


def export_command(args: argparse.Namespace) -> None:
    output = args.output.expanduser().resolve()
    if output.exists() and not args.force:
        raise BundleError(f"{output} already exists; use --force to replace it")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="session-bundle-plain-") as temporary:
        archive = Path(temporary) / "profiles.tar.gz"
        profiles = discover_profiles()
        write_bundle(profiles, archive)
        run_gpg(archive, output, prompt_passphrase(confirm=True), decrypt=False)
    print(f"Exported {len(profiles)} profile(s) to {output}.")
    print("The bundle is encrypted, but keep it private and delete it after the import.")


def import_command(args: argparse.Namespace) -> None:
    source = args.bundle.expanduser().resolve()
    if not source.is_file():
        raise BundleError(f"Profile bundle not found: {source}")
    with tempfile.TemporaryDirectory(prefix="session-bundle-plain-") as temporary:
        archive = Path(temporary) / "profiles.tar.gz"
        run_gpg(source, archive, prompt_passphrase(confirm=False), decrypt=True)
        installed = install_bundle(archive, args.destination, replace_all=args.replace_all)
    for profile in installed:
        print(f"  {profile.action} {profile.id}: {', '.join(profile.providers) or 'no session found'}")
    print(f"Point FIREFOX_PROFILE_ROOTS at {args.destination.expanduser().resolve()} and restart the gateway.")


def parser() -> argparse.ArgumentParser:
    cli = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = cli.add_subparsers(dest="command", required=True)

    export_parser = commands.add_parser("export", help="Create an encrypted bundle of this machine's sessions")
    export_parser.add_argument(
        "--output",
        type=Path,
        default=PROJECT_ROOT / "var" / "transfer" / f"browser-profiles-{datetime.now(UTC):%Y%m%d}.tar.gz.gpg",
    )
    export_parser.add_argument("--force", action="store_true")
    export_parser.set_defaults(handler=export_command)

    import_parser = commands.add_parser("import", help="Merge a bundle into the gateway's profile root")
    import_parser.add_argument("bundle", type=Path)
    import_parser.add_argument("--destination", type=Path, default=PROJECT_ROOT / "var" / "firefox-source")
    import_parser.add_argument(
        "--replace-all", action="store_true", help="also remove profiles the bundle does not name"
    )
    import_parser.set_defaults(handler=import_command)
    return cli


def main() -> int:
    os.umask(0o077)
    args = parser().parse_args()
    try:
        args.handler(args)
    except BundleError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
