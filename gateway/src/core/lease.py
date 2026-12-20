"""One process per browser profile, enforced across processes.

A second Playwright context on the same profile directory dies on a browser lock
(AGENTS.md lesson 18). With one profile that was a startup error worth a clear
message; with a pool of them it becomes a scheduling problem, because a restarted
gateway must be able to tell "another gateway holds this" from "the last run died
holding it".

A lease is a small JSON file next to the profile. It records the pid that took it,
which is what makes a stale lease reclaimable instead of permanent - and when
that process started, because a pid alone outlives its process: after a reboot
the old number is soon handed to something else (a root-owned thread, once),
and a lease that trusted the bare pid stayed "held" forever.
"""

import json
import os
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

from core.firefox.profiles import logger

LEASE_NAME = "profile.lock"


class ProfileBusyError(RuntimeError):
    """Another live process holds this profile."""


def _process_alive(pid: int) -> bool:
    """Whether `pid` still exists.

    Signal 0 performs the permission and existence checks without delivering
    anything. `PermissionError` means the pid exists but belongs to someone else,
    which still counts as alive - releasing on that basis would hand the profile
    to two processes at once.
    """
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return True
    return True


def _process_started(pid: int) -> float | None:
    """When `pid` started, as a Unix timestamp, or None where /proc cannot say.

    Field 22 of /proc/<pid>/stat is the start in clock ticks since boot; the
    boot time comes from /proc/stat. Both are fixed for the life of a process,
    so the same process always yields the same value.
    """
    try:
        stat = Path(f"/proc/{pid}/stat").read_text()
        # The command name (field 2) may contain spaces and parentheses.
        ticks = int(stat.rsplit(")", 1)[1].split()[19])
        boot = next(
            int(line.split()[1])
            for line in Path("/proc/stat").read_text().splitlines()
            if line.startswith("btime ")
        )
        return boot + ticks / os.sysconf("SC_CLK_TCK")
    except (OSError, ValueError, IndexError, StopIteration):
        return None


def _holder_alive(held: dict, pid: int) -> bool:
    """Whether the process that wrote `held` is the one running as `pid` now."""
    if not _process_alive(pid):
        return False
    started = _process_started(pid)
    if started is None:
        return True
    recorded = held.get("started")
    if isinstance(recorded, (int, float)):
        return abs(started - recorded) < 1.0
    # A lease from before "started" was recorded: a process younger than the
    # lease cannot have taken it, so its pid was recycled.
    try:
        taken = datetime.fromisoformat(held["taken_at"]).timestamp()
    except (KeyError, TypeError, ValueError):
        return True
    return started <= taken + 1.0


@dataclass
class ProfileLease:
    """A held claim on one profile directory."""

    path: Path
    pid: int

    def release(self) -> None:
        """Give the profile up. Never raises: this runs in shutdown paths."""
        try:
            held = json.loads(self.path.read_text())
        except (OSError, json.JSONDecodeError):
            return
        # Only remove our own lease. A crashed run whose pid was recycled could
        # otherwise delete the claim of whoever legitimately took over.
        if held.get("pid") == self.pid:
            try:
                self.path.unlink()
            except OSError as exc:
                logger.debug(f"Could not release {self.path}: {exc}")


def acquire(
    profile_dir: Path,
    *,
    account_id: str,
    provider: str = "Flow",
    setting: str = "FLOW_PROFILE_DIR",
) -> ProfileLease:
    """Claim `profile_dir`, reclaiming the lease of a process that is gone.

    Raises `ProfileBusyError` naming the account and the pid when the holder is
    still running, so the message says which of several accounts is stuck and
    what to stop.
    """
    profile_dir.mkdir(parents=True, exist_ok=True)
    path = profile_dir / LEASE_NAME
    try:
        held = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError):
        held = None

    if isinstance(held, dict):
        holder = held.get("pid")
        if isinstance(holder, int) and holder != os.getpid() and _holder_alive(held, holder):
            raise ProfileBusyError(
                f"The {provider} profile for account {account_id!r} ({profile_dir}) "
                f"is held by process {holder}. Another copy of this gateway is "
                f"running against the same profile - stop it, or point {setting} "
                "somewhere else."
            )
        if holder is not None:
            logger.info(
                f"Reclaiming the stale lease on {profile_dir} from process {holder}."
            )

    lease = ProfileLease(path=path, pid=os.getpid())
    path.write_text(
        json.dumps(
            {
                "pid": lease.pid,
                "started": _process_started(lease.pid),
                "account": account_id,
                "taken_at": datetime.now(UTC).isoformat(),
            },
            indent=2,
        )
    )
    return lease
