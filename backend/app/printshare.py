"""Native printer sharing between EasyGest workstations on the local network.

Every workstation already runs its own EasyGest backend listening on the LAN.
This module uses that existing service: a workstation can publish its printers
to the shop server, and accept raw ESC/POS print jobs sent by the other
approved workstations — without Windows printer sharing, without internet.

Security model: the shop server generates one random key (stored in the
company settings). Each workstation copies that key locally through its own
window (loopback only). Job submission and the directory require the key;
nothing is ever exposed without it, and configuration can only be changed
from the workstation's own window.

Reliability model: every job carries a unique identifier chosen by the sender.
Identifiers are kept durably in a local sqlite database, so a job retried
after a network cut is never printed twice, and a sender can always ask what
became of it. Jobs of one printer are executed one after another (a printer
is a serial device), which also produces the "busy" state honestly.
"""

from __future__ import annotations

import base64
import hmac
import logging
import sqlite3
import threading
import time
import uuid

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from .database import get_db
from .escpos import PrintError, PrintUnavailable, send
from .models import CompanySettings, User
from sqlalchemy.orm import Session
from .local_peripherals import _local_source
from .paths import data_dir
from .printing import printer_devices, queue_status
from .auth import require_admin

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api/printshare", tags=["printshare"])


def startup() -> None:
    """Resume or settle the jobs interrupted when the workstation last stopped."""
    try:
        _sweep_interrupted()
    except sqlite3.Error:
        log.exception("printshare startup sweep failed")

LOCK = threading.RLock()
_PRINTER_LOCKS: dict[str, threading.Lock] = {}
# Jobs currently inside send(); one per printer at most by construction.
_BUSY: set[str] = set()

_SCHEMA = """
CREATE TABLE IF NOT EXISTS jobs (
    job_id TEXT PRIMARY KEY,
    printer TEXT NOT NULL,
    requester TEXT DEFAULT '',
    bytes INTEGER DEFAULT 0,
    data BLOB,
    status TEXT NOT NULL,
    error TEXT DEFAULT '',
    created REAL NOT NULL,
    updated REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS config (
    key TEXT PRIMARY KEY,
    value TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS directory (
    ip TEXT PRIMARY KEY,
    station TEXT DEFAULT '',
    hostname TEXT DEFAULT '',
    port INTEGER DEFAULT 0,
    printers TEXT DEFAULT '[]',
    updated REAL NOT NULL
);
"""


def _db() -> sqlite3.Connection:
    path = data_dir() / "printshare.db"
    conn = sqlite3.connect(str(path), timeout=10)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.executescript(_SCHEMA)
    columns = {row[1] for row in conn.execute("PRAGMA table_info(jobs)").fetchall()}
    if "data" not in columns:
        conn.execute("ALTER TABLE jobs ADD COLUMN data BLOB")
        conn.commit()
    return conn


def _config_get(conn: sqlite3.Connection, key: str) -> str:
    row = conn.execute("SELECT value FROM config WHERE key = ?", (key,)).fetchone()
    return row[0] if row else ""


def _config_set(conn: sqlite3.Connection, key: str, value: str) -> None:
    conn.execute("INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)", (key, value))


def shared_printers() -> dict[str, bool]:
    """Printer name → sharing enabled, as configured on this workstation."""
    with LOCK:
        try:
            with _db() as conn:
                import json
                raw = _config_get(conn, "shared")
                return json.loads(raw) if raw else {}
        except sqlite3.Error:
            return {}


def local_key() -> str:
    with LOCK:
        try:
            with _db() as conn:
                return _config_get(conn, "key")
        except sqlite3.Error:
            return ""


def _from_this_window(request: Request) -> bool:
    return bool(request.client and request.client.host in {"127.0.0.1", "::1"})


def _shop_key() -> str:
    """The shop-wide key, kept in the main database on the server."""
    try:
        from .database import SessionLocal
        with SessionLocal() as db:
            settings = db.query(CompanySettings).first()
            return getattr(settings, "printshare_key", "") or "" if settings else ""
    except Exception:
        return ""


def _key_ok(request: Request) -> bool:
    offered = request.headers.get("x-printshare-key", "")
    if not offered:
        return False
    # Either this workstation's own copy or the shop key itself — a headless
    # server has no local pairing step, yet must recognize paired postes.
    for expected in {local_key(), _shop_key()} - {""}:
        if hmac.compare_digest(offered, expected):
            return True
    return False


def _guard_read(request: Request):
    """Printer inventory and job states: this window, or an approved peer."""
    if _from_this_window(request) or _key_ok(request):
        return True
    raise HTTPException(status_code=401, detail="Clé de partage requise ou accès depuis la fenêtre EasyGest de ce poste.")


def _guard_write(request: Request):
    """Configuration: only ever from the workstation's own window.

    Loopback alone is not enough — any local process can open a socket;
    the origin/referer chain must match the window of this workstation,
    the same trust rule the other peripherals endpoints already use.
    """
    if _from_this_window(request) and _local_source(request):
        return True
    raise HTTPException(status_code=401, detail="Configuration réservée à la fenêtre EasyGest de ce poste.")


def _guard_job(request: Request):
    """Job submission: approved peers exclusively — never the open network."""
    if _key_ok(request):
        return True
    raise HTTPException(status_code=401, detail="Travaux d'impression réservés aux postes approuvés (clé de partage).")


# ---------------------------------------------------------------- inventory


@router.get("/printers")
def printers(_: bool = Depends(_guard_read)):
    """This workstation's printers, their sharing flag and live state."""
    shared = shared_printers()
    devices = []
    for device in printer_devices():
        devices.append({
            "name": device.name,
            "kind": device.kind,
            "status": device.status,
            "jobs_waiting": device.jobs,
            "is_default": device.is_default,
            "shared": bool(shared.get(device.name)),
            "busy": device.name in _BUSY,
        })
    import os
    import socket
    port = int(os.getenv("EASYGEST_PORT", "8000") or 8000)
    try:
        written = (data_dir() / "runtime.port").read_text(encoding="ascii").strip()
        if written.isdigit():
            port = int(written)
    except OSError:
        pass
    from .network import lan_ips
    return {"printers": devices, "key_configured": bool(local_key()),
            "hostname": socket.gethostname(), "port": port, "lan_ips": lan_ips()}


class ShareConfig(BaseModel):
    key: str | None = Field(default=None, max_length=128)
    shared: dict[str, bool] | None = None


@router.post("/config")
def configure(payload: ShareConfig, _: bool = Depends(_guard_write)):
    import json
    with LOCK, _db() as conn:
        if payload.key is not None:
            key = payload.key.strip()
            if key and len(key) < 16:
                raise HTTPException(status_code=400, detail="Clé trop courte.")
            _config_set(conn, "key", key)
        if payload.shared is not None:
            known = {device.name for device in printer_devices()}
            clean = {name: bool(flag) for name, flag in payload.shared.items() if name in known}
            _config_set(conn, "shared", json.dumps(clean))
        conn.commit()
    return {"detail": "Configuration enregistrée.", "key_configured": bool(local_key())}


# --------------------------------------------------------------------- jobs


def _printer_lock(name: str) -> threading.Lock:
    with LOCK:
        if name not in _PRINTER_LOCKS:
            _PRINTER_LOCKS[name] = threading.Lock()
        return _PRINTER_LOCKS[name]


def _job_row(conn: sqlite3.Connection, job_id: str):
    return conn.execute(
        "SELECT job_id, printer, requester, bytes, status, error, created, updated FROM jobs WHERE job_id = ?",
        (job_id,),
    ).fetchone()


def _job_dict(row) -> dict:
    return {
        "job_id": row[0], "printer": row[1], "requester": row[2], "bytes": row[3],
        "status": row[4], "error": row[5], "created": row[6], "updated": row[7],
    }


def _set_status(job_id: str, status: str, error: str = "") -> None:
    with LOCK, _db() as conn:
        if status in {"done", "error"}:
            # Finished jobs no longer need their bytes — only their state.
            conn.execute("UPDATE jobs SET status = ?, error = ?, data = NULL, updated = ? WHERE job_id = ?",
                         (status, error, time.time(), job_id))
        else:
            conn.execute("UPDATE jobs SET status = ?, error = ?, updated = ? WHERE job_id = ?",
                         (status, error, time.time(), job_id))
        conn.commit()


def _sweep_interrupted() -> None:
    """Startup recovery, once per process.

    A job still 'queued' never reached the spooler — it is printed now.
    A job still 'printing' was cut in the middle: it may be half out of
    the printer, so it becomes 'uncertain' and is NEVER reprinted
    automatically — the cashier decides after looking at the paper.
    """
    with LOCK, _db() as conn:
        conn.execute("UPDATE jobs SET status = 'uncertain', updated = ? WHERE status = 'printing'", (time.time(),))
        rows = conn.execute("SELECT job_id, printer, data FROM jobs WHERE status = 'queued'").fetchall()
        conn.commit()
    for job_id, printer, data in rows:
        if data:
            threading.Thread(target=_execute, args=(job_id, printer, bytes(data)), daemon=True).start()


def _execute(job_id: str, printer: str, data: bytes) -> None:
    """Print one job, serialized per printer — never two jobs interleaved."""
    lock = _printer_lock(printer)
    with lock:
        _BUSY.add(printer)
        _set_status(job_id, "printing")
        try:
            send(data, printer)
        except (PrintError, PrintUnavailable, OSError) as exc:
            log.warning("printshare job %s failed on %r: %s", job_id, printer, exc)
            _set_status(job_id, "error", str(exc)[:500])
        except Exception as exc:  # never lose the state of a job silently
            log.exception("printshare job %s unexpected failure", job_id)
            _set_status(job_id, "error", f"{type(exc).__name__}: {exc}"[:500])
        else:
            _set_status(job_id, "done")
        finally:
            _BUSY.discard(printer)


class JobSubmission(BaseModel):
    job_id: str = Field(min_length=8, max_length=64)
    printer: str = Field(min_length=1, max_length=255)
    data_b64: str = Field(default="", max_length=2_000_000)
    requester: str = Field(default="", max_length=255)
    # Receipt lines, built into ESC/POS bytes on the owning workstation so its
    # drivers and settings apply — the sender never renders for a printer it
    # does not know.
    lines: list[dict] | None = None
    cut: bool = True
    kick: list[int] | None = None
    copies: int = 1
    line_spacing: int | None = None


def _build_stream(payload: "JobSubmission") -> bytes:
    """ESC/POS bytes of a lines job, rendered here on the owning poste."""
    from .escpos import Line, build
    items = payload.lines or []
    # Same budget as the raw path: a receipt is a few kilobytes, never a
    # megabyte stream — unbounded lines would fill memory and disk.
    budget = sum(
        len(str(item.get(field, "")))
        for item in items[:200]
        for field in ("text", "image", "barcode", "qr")
    )
    if budget > 1_500_000:
        raise HTTPException(status_code=400, detail="Ticket trop volumineux.")
    lines = [
        Line(
            text=str(item.get("text", "")),
            align=str(item.get("align", "left")),
            bold=bool(item.get("bold", False)),
            big=bool(item.get("big", False)),
            barcode=str(item.get("barcode", "")),
            qr=str(item.get("qr", "")),
            qr_size=int(item.get("qr_size", 6)),
            image=str(item.get("image", "")),
            image_width=int(item.get("image_width", 0)),
            image_height=int(item.get("image_height", 0)),
        )
        for item in items[:200]
    ]
    copies = min(max(int(payload.copies or 1), 1), 5)
    stream = build(lines, bool(payload.cut), line_spacing=payload.line_spacing) * copies
    if payload.kick:
        stream += bytes(value & 0xFF for value in payload.kick if isinstance(value, int))
    return stream


@router.post("/jobs")
def submit_job(payload: JobSubmission, _: bool = Depends(_guard_job)):
    """Accept a raw ESC/POS job from an approved workstation.

    Idempotent by construction: the sender picks the job identifier and may
    re-submit it after a network failure — the second submission returns the
    state of the first instead of printing again.
    """
    if payload.lines:
        try:
            data = _build_stream(payload)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Ticket illisible : {exc}")
    else:
        try:
            data = base64.b64decode(payload.data_b64, validate=True)
        except ValueError:
            raise HTTPException(status_code=400, detail="Données illisibles.")
    if not data:
        raise HTTPException(status_code=400, detail="Travail vide.")
    shared = shared_printers()
    if not shared.get(payload.printer):
        raise HTTPException(status_code=403, detail=f"L'imprimante « {payload.printer} » n'est pas partagée sur ce poste.")

    with LOCK, _db() as conn:
        row = _job_row(conn, payload.job_id)
        if row is not None:
            # Same identifier seen before: answer with its state, never reprint.
            return _job_dict(row) | {"duplicate": True}
        now = time.time()
        conn.execute(
            "INSERT INTO jobs (job_id, printer, requester, bytes, data, status, created, updated) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)",
            (payload.job_id, payload.printer, payload.requester, len(data), data, now, now),
        )
        conn.commit()

    thread = threading.Thread(target=_execute, args=(payload.job_id, payload.printer, data), daemon=True)
    thread.start()
    with LOCK, _db() as conn:
        row = _job_row(conn, payload.job_id)
        return _job_dict(row)


@router.get("/jobs/{job_id}")
def job_status(job_id: str, _: bool = Depends(_guard_read)):
    with LOCK, _db() as conn:
        row = _job_row(conn, job_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Travail inconnu de ce poste.")
    return _job_dict(row)


@router.get("/jobs")
def job_list(limit: int = 30, _: bool = Depends(_guard_read)):
    limit = max(1, min(limit, 200))
    with LOCK, _db() as conn:
        rows = conn.execute(
            "SELECT job_id, printer, requester, bytes, status, error, created, updated FROM jobs ORDER BY created DESC LIMIT ?",
            (limit,),
        ).fetchall()
    return {"jobs": [_job_dict(row) for row in rows], "busy": sorted(_BUSY)}


# ---------------------------------------------------------------- directory
# The shop server keeps the announcements of every workstation; postes fetch
# it and cache it so printing keeps working while the server is off.


class Announcement(BaseModel):
    station: str = Field(default="", max_length=255)
    hostname: str = Field(default="", max_length=255)
    port: int = Field(default=8000, ge=1, le=65535)
    printers: list[dict] = Field(default_factory=list, max_length=40)
    # Self-reported LAN address: the server's own window announces from
    # loopback, which would otherwise send every poste back to itself.
    ip: str = Field(default="", max_length=45)


@router.post("/announce")
def announce(payload: Announcement, request: Request, _: bool = Depends(_guard_job)):
    import json
    import ipaddress
    # The source address the server observes is the one other postes can
    # reach the announcer through — it cannot be spoofed into redirecting
    # receipts elsewhere, and it is always on the network the shop uses.
    # The self-reported address only fills the loopback case: the server's
    # own window announces from 127.0.0.1.
    seen = request.client.host if request.client else ""
    ip = ""
    try:
        if seen and not ipaddress.ip_address(seen).is_loopback:
            ip = seen
    except ValueError:
        pass
    if not ip:
        try:
            candidate = ipaddress.ip_address(payload.ip) if payload.ip else None
        except ValueError:
            candidate = None
        if candidate and not candidate.is_loopback:
            ip = str(candidate)
    if not ip:
        raise HTTPException(status_code=400, detail="Le poste doit joindre le serveur par son adresse du réseau local (pas 127.0.0.1).")
    # The announcer decides which of its printers are shared — the directory
    # only sanitizes and stores what the key-authenticated workstation declares.
    printers = []
    for entry in payload.printers[:40]:
        name = str(entry.get("name", ""))[:255]
        if name:
            printers.append({"name": name, "kind": str(entry.get("kind", ""))[:60]})
    with LOCK, _db() as conn:
        # A workstation keeps exactly one row: when its address changes
        # (new DHCP lease, other network card), the former address must not
        # keep receiving print jobs.
        conn.execute(
            "DELETE FROM directory WHERE ip != ? AND (station = ? OR (hostname != '' AND hostname = ?))",
            (ip, payload.station, payload.hostname),
        )
        conn.execute(
            "INSERT OR REPLACE INTO directory (ip, station, hostname, port, printers, updated) VALUES (?, ?, ?, ?, ?, ?)",
            (ip, payload.station, payload.hostname, payload.port, json.dumps(printers), time.time()),
        )
        conn.commit()
    return {"detail": "Annonce enregistrée."}


@router.get("/directory")
def directory(_: bool = Depends(_guard_read)):
    import json
    now = time.time()
    with LOCK, _db() as conn:
        rows = conn.execute("SELECT ip, station, hostname, port, printers, updated FROM directory").fetchall()
    postes = []
    for ip, station, hostname, port, printers, updated in rows:
        postes.append({
            "ip": ip, "station": station, "hostname": hostname, "port": port,
            "printers": json.loads(printers or "[]"),
            "updated": updated,
            "stale": now - updated > 300,
        })
    return {"postes": postes}


@router.get("/server-key")
def server_key(db: Session = Depends(get_db), user: User = Depends(require_admin)):
    """The shop's sharing key, generated once on the server.

    Administrator sessions only: the key authorizes printing on every
    workstation, so it is handed out no wider than the people who manage
    the shop. It lives in the main database — never in the receipt
    settings, whose legacy format must survive untouched — so backups,
    restores and server takeovers carry it and the workstations keep
    printing without re-pairing.
    """
    import secrets
    settings = db.query(CompanySettings).first()
    if settings is None:
        raise HTTPException(status_code=400, detail="Boutique non configurée.")
    if not getattr(settings, "printshare_key", ""):
        settings.printshare_key = secrets.token_hex(24)
        db.commit()
    return {"key": settings.printshare_key}
