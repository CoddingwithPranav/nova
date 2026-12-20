"""Generated media the lab already copied is removed after its retention."""

import os
from pathlib import Path

from core import sweeper


def aged(path: Path, days: float, size: int = 3) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"x" * size)
    old = 1_700_000_000 - days * 86_400
    os.utime(path, (old, old))
    return path


def test_old_files_go_and_recent_ones_stay(tmp_path: Path) -> None:
    aged(tmp_path / "old.mp4", 10)
    aged(tmp_path / "antigravity" / "older.png", 30, size=5)
    aged(tmp_path / "fresh.jpg", 1)
    (tmp_path / "keep-dir").mkdir()

    removed, freed = sweeper.sweep(tmp_path, older_than_days=7, now=1_700_000_000)

    assert (removed, freed) == (2, 8)
    assert not (tmp_path / "old.mp4").exists()
    assert (tmp_path / "fresh.jpg").exists()
    assert (tmp_path / "keep-dir").is_dir()


def test_zero_retention_disables_the_sweep(tmp_path: Path, monkeypatch) -> None:
    aged(tmp_path / "old.mp4", 100)
    monkeypatch.setenv(sweeper.RETENTION_ENV, "0")
    assert sweeper.sweep(tmp_path, now=1_700_000_000) == (0, 0)
    assert (tmp_path / "old.mp4").exists()


def test_retention_falls_back_on_garbage(monkeypatch) -> None:
    monkeypatch.setenv(sweeper.RETENTION_ENV, "soon")
    assert sweeper.retention_days() == 7
    monkeypatch.setenv(sweeper.RETENTION_ENV, "2.5")
    assert sweeper.retention_days() == 2.5


def test_a_missing_directory_is_nothing_to_do(tmp_path: Path) -> None:
    assert sweeper.sweep(tmp_path / "nope", older_than_days=1) == (0, 0)
