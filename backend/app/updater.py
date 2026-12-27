"""Remote update of the Windows package installed on customer machines.

The server publishes each release on GitHub; every installation polls that
repository, downloads the new executable and swaps it in through a small
batch script that runs after the current process exits (Windows keeps a
running .exe locked, so it cannot overwrite itself).
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import unquote

from .version import (
    APP_VERSION,
    UPDATE_ASSET,
    UPDATE_INSTALLER_ASSET,
    UPDATE_REPO,
    is_newer,
)

RELEASE_API = "https://api.github.com/repos/{repo}/releases/latest"
# Public release page: redirects to /releases/tag/vX.Y.Z and, unlike the API,
# is not subject to the 60 requests per hour per IP address limit — several
# workstations of a shop share one address and emptied that quota.
RELEASE_PAGE = "https://github.com/{repo}/releases/latest"
RELEASE_TAG_MARKER = "/releases/tag/"
DOWNLOAD_URL = "https://github.com/{repo}/releases/download/{tag}/{asset}"
TIMEOUT = 30
ATTEMPTS = 4
CHUNK = 256 * 1024


def _ssl_context() -> ssl.SSLContext:
    """Trusted authorities, taken from certifi when the app is packaged.

    A frozen executable carries no system certificate store, and a proxy that
    cuts the connection makes OpenSSL report UNEXPECTED_EOF_WHILE_READING.
    """
    try:
        import certifi

        return ssl.create_default_context(cafile=certifi.where())
    except Exception:  # noqa: BLE001 - fall back to the system store
        return ssl.create_default_context()


def _urlopen(request: urllib.request.Request, timeout: int):
    return urllib.request.urlopen(request, timeout=timeout, context=_ssl_context())


def _friendly(exc: Exception) -> str:
    """Say what the user can act on, not what OpenSSL printed."""
    text = str(exc)
    if isinstance(exc, urllib.error.HTTPError) and exc.code in (403, 429):
        return (
            "le serveur de mise à jour limite les demandes depuis cette "
            "connexion Internet. Réessayez dans une heure."
        )
    if "EOF" in text or "SSL" in text.upper():
        return (
            "la connexion sécurisée a été coupée (Internet instable, pare-feu "
            "ou antivirus). Réessayez dans un instant."
        )
    return text


@dataclass
class Release:
    version: str
    download_url: str  # portable executable
    installer_url: str  # EasyGest_Setup.exe
    notes: str
    published_at: str


class UpdateError(RuntimeError):
    pass


def _repo() -> str:
    return os.getenv("UPDATE_REPO", UPDATE_REPO)


def asset_url_exists(url: str) -> bool:
    """True when the release asset answers — a missing file on GitHub is a 404,
    an unreachable proxy raises and is also treated as unavailable."""
    try:
        request = urllib.request.Request(url, method="HEAD")
        with _urlopen(request, TIMEOUT) as response:
            return response.status < 400
    except Exception:  # noqa: BLE001 - network error or 404
        return False


def is_packaged() -> bool:
    return bool(getattr(sys, "frozen", False))


def is_installed() -> bool:
    """True when the app was set up with EasyGest_Setup.exe.

    The Inno Setup uninstaller sits next to the program, and the installed
    copy usually lives in a folder only an administrator may write to, so the
    update has to run the new installer instead of swapping the file.
    """
    if not is_packaged():
        return False
    folder = Path(sys.executable).resolve().parent
    return any(folder.glob("unins*.exe"))


def _headers() -> dict[str, str]:
    return {"User-Agent": f"EasyGest/{APP_VERSION}"}


def _latest_tag() -> str:
    """Tag of the latest release, read from the redirect of the release page."""
    request = urllib.request.Request(
        RELEASE_PAGE.format(repo=_repo()), headers=_headers(), method="HEAD"
    )
    last: Exception | None = None
    for attempt in range(ATTEMPTS):
        try:
            with _urlopen(request, TIMEOUT) as response:
                final = response.geturl()
            break
        except (urllib.error.URLError, ssl.SSLError, TimeoutError, OSError) as exc:
            last = exc
            time.sleep(1.5 * (attempt + 1))
    else:
        raise UpdateError(
            f"Serveur de mise à jour injoignable : {_friendly(last or OSError())}"
        ) from last
    if RELEASE_TAG_MARKER not in final:
        raise UpdateError("Aucune version publiée.")
    tag = final.split(RELEASE_TAG_MARKER, 1)[1].split("?", 1)[0].split("/", 1)[0]
    return unquote(tag).strip()


def _release_details(tag: str) -> tuple[str, str]:
    """Release notes and date, best effort: the API may be rate limited."""
    request = urllib.request.Request(
        RELEASE_API.format(repo=_repo()),
        headers={"Accept": "application/vnd.github+json", **_headers()},
    )
    try:
        with _urlopen(request, TIMEOUT) as response:
            payload = json.load(response)
    except (
        urllib.error.URLError,
        ssl.SSLError,
        TimeoutError,
        OSError,
        json.JSONDecodeError,
    ):
        return "", ""
    if str(payload.get("tag_name", "")) != tag:
        return "", ""
    return (
        str(payload.get("body", "") or ""),
        str(payload.get("published_at", "") or ""),
    )


def _latest_release_from_api() -> Release:
    """Fallback on the REST API when the release page cannot be read."""
    request = urllib.request.Request(
        RELEASE_API.format(repo=_repo()),
        headers={"Accept": "application/vnd.github+json", **_headers()},
    )
    last: Exception | None = None
    payload = None
    for attempt in range(ATTEMPTS):
        try:
            with _urlopen(request, TIMEOUT) as response:
                payload = json.load(response)
            break
        except (
            urllib.error.URLError,
            ssl.SSLError,
            TimeoutError,
            OSError,
            json.JSONDecodeError,
        ) as exc:
            last = exc
            time.sleep(1.5 * (attempt + 1))
    if payload is None:
        raise UpdateError(
            f"Serveur de mise à jour injoignable : {_friendly(last or OSError())}"
        ) from last

    def url_of(name: str) -> str:
        return next(
            (
                asset["browser_download_url"]
                for asset in payload.get("assets", [])
                if asset.get("name") == name
            ),
            "",
        )

    return Release(
        version=str(payload.get("tag_name", "")),
        download_url=url_of(os.getenv("UPDATE_ASSET", UPDATE_ASSET)),
        installer_url=url_of(UPDATE_INSTALLER_ASSET),
        notes=str(payload.get("body", "") or ""),
        published_at=str(payload.get("published_at", "") or ""),
    )


def _latest_release_from_central() -> Release:
    """Last resort: the hosted central relays the version check, for the shop
    networks GitHub does not reach at all. The central is known-good because
    the licence synchronization already uses it."""
    from . import licensing

    base = licensing.central_url()
    if not base:
        raise UpdateError("Serveur de mise à jour injoignable.")
    request = urllib.request.Request(
        f"{base}/api/central/public/updates/latest", headers=_headers()
    )
    try:
        with _urlopen(request, TIMEOUT) as response:
            payload = json.load(response)
    except (urllib.error.URLError, ssl.SSLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
        raise UpdateError(
            f"Serveur de mise à jour injoignable : {_friendly(exc)}"
        ) from exc
    tag = str(payload.get("version", "") or "").strip()
    if not tag:
        raise UpdateError("Aucune version publiée.")
    repo = _repo()
    return Release(
        version=tag,
        download_url=DOWNLOAD_URL.format(
            repo=repo, tag=tag, asset=os.getenv("UPDATE_ASSET", UPDATE_ASSET)
        ),
        installer_url=DOWNLOAD_URL.format(
            repo=repo, tag=tag, asset=UPDATE_INSTALLER_ASSET
        ),
        notes=str(payload.get("notes", "") or ""),
        published_at=str(payload.get("published_at", "") or ""),
    )


def latest_release() -> Release:
    """Latest published release, without depending on the API quota.

    The version comes from the release page redirect and the files from the
    stable ``releases/download/<tag>/<asset>`` addresses; the API is only
    asked for the notes, and used as a whole only if the page is unreachable.
    When GitHub cannot be reached at all, the hosted central relays the check.
    """
    try:
        tag = _latest_tag()
    except UpdateError as page_error:
        try:
            return _latest_release_from_api()
        except UpdateError:
            try:
                return _latest_release_from_central()
            except UpdateError:
                raise page_error from None
    repo = _repo()
    notes, published_at = _release_details(tag)
    return Release(
        version=tag,
        download_url=DOWNLOAD_URL.format(
            repo=repo, tag=tag, asset=os.getenv("UPDATE_ASSET", UPDATE_ASSET)
        ),
        installer_url=DOWNLOAD_URL.format(
            repo=repo, tag=tag, asset=UPDATE_INSTALLER_ASSET
        ),
        notes=notes,
        published_at=published_at,
    )


def update_available(release: Release) -> bool:
    return bool(release.version) and is_newer(release.version, APP_VERSION)


def _download(url: str, destination: Path, attempts: int = ATTEMPTS, timeout: int = TIMEOUT * 10, deadline: float | None = None) -> None:
    """Fetch the release, resuming where a cut connection left off.

    Downloads of forty megabytes over a shaky line fail often; restarting from
    zero each time never finishes, so the partial file is kept and the server
    is asked for the rest.
    """
    # Keyed by URL: bytes of a previous release must never be resumed into
    # a newer installer — appending one version to another corrupts it, and
    # a corrupt installer aborts the boot-time update chain entirely.
    key = hashlib.sha1(url.encode("utf-8")).hexdigest()[:10]
    partial = destination.with_name(f"{destination.name}.{key}.part")
    last: Exception | None = None
    started = time.monotonic()
    for attempt in range(attempts):
        done = partial.stat().st_size if partial.exists() else 0
        headers = {"User-Agent": f"EasyGest/{APP_VERSION}"}
        if done:
            headers["Range"] = f"bytes={done}-"
        request = urllib.request.Request(url, headers=headers)
        try:
            with _urlopen(request, timeout) as response:
                mode = "ab" if done and response.status == 206 else "wb"
                if mode == "wb":
                    done = 0
                with open(partial, mode) as handle:
                    while True:
                        if deadline is not None and time.monotonic() - started > deadline:
                            raise UpdateError("Téléchargement trop long : reporté au prochain démarrage.")
                        block = response.read(CHUNK)
                        if not block:
                            break
                        handle.write(block)
            if partial.stat().st_size < 1_000_000:
                raise UpdateError("Fichier téléchargé incomplet.")
            destination.unlink(missing_ok=True)
            shutil.move(str(partial), str(destination))
            return
        except (
            urllib.error.URLError,
            ssl.SSLError,
            socket.timeout,
            TimeoutError,
            OSError,
        ) as exc:
            last = exc
            time.sleep(2.0 * (attempt + 1))
    partial.unlink(missing_ok=True)
    raise UpdateError(
        f"Téléchargement impossible : {_friendly(last or OSError())}"
    ) from last


def _short(path: Path) -> str:
    """8.3 ASCII-only form of a path, for files cmd.exe reads.

    Batch files are decoded in the console OEM codepage, not UTF-8: an
    accented user folder (« Ange Éric ») breaks every path the script
    references. Short names are pure ASCII on every Windows volume; the
    plain path is the fallback when they are disabled.
    """
    if sys.platform != "win32":
        return str(path)
    import ctypes

    buffer = ctypes.create_unicode_buffer(1024)
    length = ctypes.windll.kernel32.GetShortPathNameW(str(path), buffer, 1024)
    return buffer.value if length else str(path)


SWAP_SCRIPT = """@echo off
rem Replaces the running executable once it has exited, then restarts it.
timeout /t 3 /nobreak >nul
:retry
move /y "{new}" "{current}" >nul 2>&1
if errorlevel 1 (
  timeout /t 2 /nobreak >nul
  goto retry
)
start "" "{current}" {args}
del "%~f0"
"""


def _relaunch_args() -> str:
    """Command-line flags the updated copy must keep (--server, headless…).

    A portable server restarted without them would silently come back in
    desktop mode. list2cmdline gives the quoting Windows batch expects.
    """
    return subprocess.list2cmdline(sys.argv[1:])


def _install_command(installer: Path) -> str:
    """One cmd /c line: install once the app has exited, then relaunch it.

    Inline rather than a batch file: a script sitting in a writable folder
    can be edited while the installer runs (cmd reads batch files lazily),
    which would execute arbitrary commands with the installer's rights.
    The command line itself is fixed once the process starts — and being
    Unicode end to end, accented paths survive every console codepage.
    """
    exe = Path(sys.executable).resolve()
    args = _relaunch_args()
    inner = (
        # The cmd process inherits this process's environment, including
        # PyInstaller's _MEIPASS2: left in place, the relaunched onefile
        # executable would look for its runtime in the extraction folder the
        # old instance removes on exit — the server would never come back.
        # ping rather than timeout: timeout exits with an error whenever
        # stdin is redirected, which would abort the whole && chain.
        'set "_MEIPASS2=" && '
        f"ping 127.0.0.1 -n 4 >nul && "
        f'"{installer}" /SILENT /NORESTART && '
        f'start "" "{exe}"'
    )
    if args:
        inner += f" {args}"
    # /d: never run the Command Processor AutoRun registry command — it is
    # writable without rights, and this cmd can end up elevated.
    return f'cmd /d /c "{inner}"'


def _launch_elevated(installer: Path) -> bool:
    """Run the install command with the rights the installer requires.

    Already SYSTEM/administrator: plain detached start. Otherwise the
    installer would silently refuse to run (CreateProcess cannot elevate),
    so go through ShellExecute "runas" — one consent prompt per update.
    """
    import ctypes

    if sys.platform != "win32":
        return False
    command = _install_command(installer)
    try:
        admin = bool(ctypes.windll.shell32.IsUserAnAdmin())
    except Exception:  # noqa: BLE001
        admin = False
    if admin:
        subprocess.Popen(
            command,
            close_fds=True,
            creationflags=getattr(subprocess, "DETACHED_PROCESS", 0),
        )
        return True
    code = ctypes.windll.shell32.ShellExecuteW(
        None, "runas", "cmd.exe", command[len("cmd "):], None, 0
    )
    return int(code) > 32


def install(release: Release) -> Path:
    """Fetch the new version and schedule it; the caller then exits.

    An installed copy runs the new EasyGest_Setup.exe silently (it upgrades in
    place and keeps the data, which lives in %PROGRAMDATA%); a portable copy has
    its own file swapped by a small script once the process has exited.
    """
    if not is_packaged():
        raise UpdateError(
            "La mise à jour automatique n'est disponible que depuis "
            "l'application installée (EasyGest.exe)."
        )

    if is_installed():
        if not release.installer_url:
            raise UpdateError(
                "Aucun installateur EasyGest_Setup.exe dans cette version."
            )
        staged = Path(tempfile.gettempdir()) / "EasyGest_Setup.exe"
        _download(release.installer_url, staged)
        if not _launch_elevated(staged):
            raise UpdateError(
                "Installation refusée : les droits administrateur sont nécessaires."
            )
        return staged

    if not release.download_url:
        raise UpdateError("Aucun fichier d'installation dans cette version.")
    current = Path(sys.executable).resolve()
    staged = current.with_name(f"{current.stem}.new{current.suffix}")
    _download(release.download_url, staged)

    script = Path(tempfile.gettempdir()) / "easygest_update.bat"
    script.write_text(
        SWAP_SCRIPT.format(new=_short(staged), current=_short(current), args=_relaunch_args()), encoding="utf-8"
    )
    subprocess.Popen(
        ["cmd", "/c", "start", "", "/min", str(script)],
        close_fds=True,
        creationflags=getattr(subprocess, "DETACHED_PROCESS", 0),
    )
    return staged


def _staging_dir() -> Path:
    from .paths import data_dir

    folder = data_dir() / "updates"
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def _marker() -> Path:
    return _staging_dir() / "pending.json"


def pending_update() -> tuple[str, Path] | None:
    """Version already downloaded and waiting to be installed at next start."""
    marker = _marker()
    if not marker.exists():
        return None
    try:
        data = json.loads(marker.read_text(encoding="utf-8"))
        version = str(data.get("version", ""))
        target = Path(str(data.get("file", "") or "."))
    except (OSError, json.JSONDecodeError, ValueError):
        return None
    file = str(data.get("file", ""))
    if file and not target.exists():
        clear_pending()
        return None
    if not file and not is_installed():
        clear_pending()
        return None
    if not version or not is_newer(version, APP_VERSION):
        clear_pending()
        return None
    return version, (target if file else None)


def clear_pending() -> None:
    pending = _marker()
    try:
        if pending.exists():
            data = json.loads(pending.read_text(encoding="utf-8"))
            if str(data.get("file", "")):
                # The marker sits in a directory every Windows account can
                # write: never let it aim the deletion outside the staging
                # folder — the startup task runs this as SYSTEM.
                target = Path(str(data.get("file", "")))
                try:
                    inside = target.resolve().is_relative_to(_staging_dir().resolve())
                except OSError:
                    inside = False
                if inside:
                    target.unlink(missing_ok=True)
    except (OSError, json.JSONDecodeError, ValueError):
        pass
    pending.unlink(missing_ok=True)


def stage_update() -> str:
    """Download the new version in the background, without installing it.

    Installing while the user works would close the application under their
    hands; the file is kept and applied the next time EasyGest starts.
    """
    if not is_packaged():
        return ""
    already = pending_update()
    release = latest_release()
    if not update_available(release):
        if already:
            clear_pending()
        return ""
    if already and already[0] == release.version:
        return already[0]
    clear_pending()

    installed = is_installed()
    if installed:
        if not release.installer_url:
            raise UpdateError("Aucun installateur EasyGest_Setup.exe dans cette version.")
        # Only the version is remembered: the installer will be fetched
        # again over HTTPS at apply time. The data directory is writable by
        # every Windows account of the computer — a file staged there for
        # days could be swapped, and the boot task runs as SYSTEM.
        _marker().write_text(
            json.dumps({"version": release.version, "file": ""}),
            encoding="utf-8",
        )
        return release.version
    url = release.download_url
    if not url:
        raise UpdateError("Aucun fichier d'installation dans cette version.")
    target = _staging_dir() / Path(sys.executable).name
    _download(url, target)
    _marker().write_text(
        json.dumps({"version": release.version, "file": str(target)}),
        encoding="utf-8",
    )
    return release.version


def apply_pending() -> bool:
    """Install a downloaded version. True when the caller must exit at once."""
    pending = pending_update()
    if pending is None or not is_packaged():
        return False
    _version, staged = pending
    try:
        if is_installed():
            # Fetch the installer again, over HTTPS, at apply time: whatever a
            # local user planted in the writable data directory is never run.
            try:
                release = latest_release()
                if not is_newer(release.version, APP_VERSION):
                    # The staged release was withdrawn and an older one is
                    # exposed again: never downgrade, drop the marker.
                    clear_pending()
                    return False
                if not release.installer_url:
                    return False
                fresh = Path(tempfile.gettempdir()) / "EasyGest_Setup_update.exe"
                # This download delays the server start and every workstation
                # behind it: keep the worst case around a minute rather than
                # twenty — a very slow line simply retries at the next boot.
                _download(release.installer_url, fresh, attempts=2, timeout=20, deadline=50)
            except UpdateError:
                return False  # offline at boot: start normally, retry next time
            if not _launch_elevated(fresh):
                return False
        else:
            current = Path(sys.executable).resolve()
            script = Path(tempfile.gettempdir()) / "easygest_update.bat"
            script.write_text(
                SWAP_SCRIPT.format(new=_short(staged), current=_short(current), args=_relaunch_args()), encoding="utf-8"
            )
            subprocess.Popen(
                ["cmd", "/c", "start", "", "/min", str(script)],
                close_fds=True,
                creationflags=getattr(subprocess, "DETACHED_PROCESS", 0),
            )
    except OSError:
        return False
    _marker().unlink(missing_ok=True)
    return True


def auto_update_enabled() -> bool:
    """Whether this installation may download and apply updates by itself.

    On by default; the software owner can switch a client off from his
    console — the decision travels inside the signed licence. The
    EASYGEST_AUTO_UPDATE=0 environment variable stays a hard local kill
    switch for pilot machines. Without any central answer yet (fresh
    install, first hour), the default applies.
    """
    if os.getenv("EASYGEST_AUTO_UPDATE", "1") == "0":
        return False
    try:
        from .database import SessionLocal
        from .models import LicenseState

        with SessionLocal() as db:
            row = db.query(LicenseState).first()
            if row is not None and row.directives_state:
                state = json.loads(row.directives_state)
                if isinstance(state, dict) and "auto_update" in state:
                    return bool(state["auto_update"])
    except Exception:  # noqa: BLE001 - an update check must never block anything
        pass
    return True


def stage_in_background(delay: float = 20.0) -> None:
    """Prepare versions in the background while updates stay enabled.

    The switch is read again at every pass, so a console change applies
    within hours without restarting the application.
    """
    if not is_packaged():
        return

    def run() -> None:
        time.sleep(delay)
        while True:
            try:
                if auto_update_enabled():
                    stage_update()
            except UpdateError:
                pass
            except Exception:  # noqa: BLE001 - never kill the loop
                pass
            time.sleep(6 * 3600)

    threading.Thread(target=run, daemon=True).start()


def shutdown_soon(delay: float = 1.5) -> None:
    """Let the HTTP response reach the browser before the process dies."""

    def stop() -> None:
        time.sleep(delay)
        os._exit(0)

    threading.Thread(target=stop, daemon=True).start()
