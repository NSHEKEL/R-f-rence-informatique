"""Where EasyGest keeps the data that must survive updates and reinstalls.

Application files live in Program Files (read-only once installed), so the
database, the signing key, the backups and the deployment settings are stored
in a shared data directory instead:

    Windows : %PROGRAMDATA%\\EasyGest
    Linux   : ~/.local/share/EasyGest

The Windows folder is shared by every account of the computer on purpose: a
per-user folder made the shop lose its company settings whenever the program
was started from another session or with administrator rights (an update run
as administrator wrote into the administrator's own profile).

Older installations kept their files in ``%APPDATA%\\EasyGest`` — or, before
the rename, in ``~/ReferenceInformatique``; both are adopted as-is, and the
per-user folder is copied into the shared one on first start so no data is
lost.
"""

import os
import shutil
import sys
import uuid
from pathlib import Path

APP_DIR_NAME = "EasyGest"
LEGACY_DIR = Path.home() / "ReferenceInformatique"
LEGACY_DB_NAME = "reference.db"
DB_NAME = "easygest.db"


def _user_data_dir() -> Path:
    base = os.getenv("APPDATA") or str(Path.home() / "AppData" / "Roaming")
    return Path(base) / APP_DIR_NAME


def _shared_data_dir() -> Path:
    base = os.getenv("PROGRAMDATA") or "C:\\ProgramData"
    return Path(base) / APP_DIR_NAME


def _holds_database(directory: Path) -> bool:
    return (directory / DB_NAME).exists() or (directory / LEGACY_DB_NAME).exists()


def _adopt_user_folder(shared: Path) -> None:
    """Move a database created by an earlier, per-user installation.

    Copies rather than moves: the old folder stays as a safety net in case the
    shared folder cannot be written to.
    """
    previous = _user_data_dir()
    if not _holds_database(previous):
        return
    try:
        shared.mkdir(parents=True, exist_ok=True)
        for item in previous.iterdir():
            target = shared / item.name
            if target.exists():
                continue
            if item.is_dir():
                shutil.copytree(item, target)
            else:
                shutil.copy2(item, target)
    except OSError:
        pass


def _default_data_dir() -> Path:
    if sys.platform == "win32":
        shared = _shared_data_dir()
        if not _holds_database(shared):
            _adopt_user_folder(shared)
        try:
            shared.mkdir(parents=True, exist_ok=True)
            probe = shared / ".write-test"
            probe.touch()
            probe.unlink()
            return shared
        except OSError:
            # Locked-down machine: fall back to the per-user folder.
            return _user_data_dir()
    return Path.home() / ".local" / "share" / APP_DIR_NAME


def data_dir() -> Path:
    """Directory holding the user's data, created on first use.

    ``EASYGEST_DATA_DIR`` overrides it (used to point several machines at a
    shared folder, or to run tests on a scratch directory).
    """
    override = os.getenv("EASYGEST_DATA_DIR", "").strip()
    if override:
        directory = Path(override).expanduser()
    elif LEGACY_DIR.exists():
        directory = LEGACY_DIR
    else:
        directory = _default_data_dir()
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def log_path() -> Path:
    system = os.getenv("USERNAME", "").upper() == "SYSTEM" or "systemprofile" in str(Path.home()).lower()
    local = os.getenv("LOCALAPPDATA")
    directory = Path(local) / APP_DIR_NAME / "Logs" if local and not system else data_dir() / "Logs"
    try:
        directory.mkdir(parents=True, exist_ok=True)
    except OSError:
        directory = data_dir() / "Logs"
        directory.mkdir(parents=True, exist_ok=True)
    return directory / "easygest.log"


def open_logs_directory(folder=None):
    allowed = {str(path.absolute()).casefold() for path in (
        log_path().parent, data_dir() / "Logs", Path(os.getenv("PROGRAMDATA", "C:\\ProgramData")) / APP_DIR_NAME / "Logs",
    )}
    target = Path(folder) if folder else log_path().parent
    if str(target).startswith(("\\\\", "//")) or str(target.absolute()).casefold() not in allowed:
        raise PermissionError("Seuls les dossiers de journaux EasyGest locaux sont autorisés")
    if not hasattr(os, "startfile"):
        raise OSError("Ouverture du dossier disponible dans l'application Windows")
    os.startfile(str(target))


def database_file() -> Path:
    """SQLite file of a single-workstation install, legacy name included."""
    directory = data_dir()
    legacy = directory / LEGACY_DB_NAME
    current = legacy if legacy.exists() else directory / DB_NAME
    apply_pending_restore(current)
    return current


def apply_pending_restore(current: Path) -> None:
    """Swap in a backup uploaded through "Restaurer une sauvegarde".

    The running application holds the database open, so a restore only drops
    the file here; it is installed on the next start, before any connection.
    """
    pending = data_dir() / "restore-pending.db"
    if not pending.exists():
        return
    if current.exists():
        previous = current.with_suffix(current.suffix + ".before-restore")
        if previous.exists():
            previous.replace(backups_dir() / f"easygest-{uuid.uuid4().hex}.before-restore")
        current.replace(previous)
    for suffix in ("-wal", "-shm"):
        stale = current.with_name(current.name + suffix)
        if stale.exists():
            stale.unlink()
    pending.replace(current)
    # A copy taken during a server transfer carries the write lock; the machine
    # that installs it is precisely the one that must accept writes again.
    try:
        import sqlite3
        connection = sqlite3.connect(str(current))
        try:
            columns = {row[1] for row in connection.execute("PRAGMA table_info(company_settings)")}
            if "failover_locked" in columns:
                connection.execute("UPDATE company_settings SET failover_locked = 0, failover_new_server = ''")
                connection.commit()
        finally:
            connection.close()
    except sqlite3.Error:
        pass
    # The cached replication snapshot still holds the pre-restore database.
    # Non-fatal: a locked file on Windows must never abort the unlock above.
    try:
        (data_dir() / "standby-source.zip").unlink(missing_ok=True)
    except OSError:
        pass
    try:
        (data_dir() / "last-restore.txt").write_text("1", encoding="ascii")
    except OSError:
        pass


def backups_dir() -> Path:
    directory = data_dir() / "backups"
    directory.mkdir(parents=True, exist_ok=True)
    return directory
