"""Takeover (« Devenir le serveur principal ») and standby replication.

The shop keeps a single authoritative database. Transferring it to another PC
goes through these steps:

1. The old server is asked to prepare: it writes a fresh backup *before*
   locking itself, so the copy carries ``failover_locked = False`` and the new
   server never inherits the lock.
2. The new server downloads that copy, verifies it and schedules the restore.
3. After its restart, the takeover is finished: the old server learns the new
   address so that workstations asking it are redirected.

A standby post pulls a copy of the newest backup every few minutes with a
dedicated token; if the principal dies, its latest copy can be restored even
though the old server cannot be locked anymore.
"""

import hashlib
import json
import logging
import os
import secrets
import sys
import threading
import time
from datetime import datetime, timezone

import httpx
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from . import backup
from .auth import require_admin
from .database import SessionLocal, get_db
from .models import CompanySettings, User
from .paths import data_dir

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/network/failover", tags=["failover"])

STATE_FILE = "failover-takeover.json"
STANDBY_PREFIX = "secours-"
SETTLE_SECONDS = 8
SNAPSHOT_MIN_SECONDS = 600
STANDBY_SOURCE = "standby-source.zip"
STANDBY_KEEP = 4
STANDBY_INTERVAL = 900


def settings_row(db: Session) -> CompanySettings:
    row = db.query(CompanySettings).first()
    if row is None:
        row = CompanySettings()
        db.add(row)
        db.commit()
        db.refresh(row)
    return row


def moved_state(db: Session) -> dict:
    row = db.query(CompanySettings).first()
    locked = bool(row and getattr(row, "failover_locked", False))
    return {"moved": locked, "new_server": (row.failover_new_server or "") if row else "", "locked": locked}


@router.get("/moved")
def moved(db: Session = Depends(get_db)):
    """Public probe: workstations ask whether this server stopped being the principal."""
    return moved_state(db)


def _newest_backup():
    entries = backup.listing()
    if not entries:
        raise HTTPException(500, "Aucune sauvegarde disponible")
    return entries[0]


@router.post("/prepare")
def prepare(db: Session = Depends(get_db), _: User = Depends(require_admin)):
    """Lock first, then backup: no sale may commit between the snapshot and the
    lock. The copy carries the lock flag, which the restore path clears."""
    row = settings_row(db)
    if not backup.IS_SQLITE:
        raise HTTPException(400, "La bascule automatique concerne la base locale SQLite du magasin")
    row.failover_locked = True
    db.commit()
    # Let the sales that passed the write gate just before the lock finish:
    # their commit must be inside the snapshot, or a receipt printed on the old
    # server would exist nowhere after the transfer.
    time.sleep(SETTLE_SECONDS)
    try:
        path = backup.create(db, reason="bascule", mirror_required=False)
    except Exception as exc:
        row.failover_locked = False
        db.commit()
        raise HTTPException(500, f"Sauvegarde impossible, verrou retiré : {exc}")
    return {"backup": path.name, "size": path.stat().st_size, "detail": "Écritures verrouillées puis sauvegarde faite."}


@router.get("/package")
def package(db: Session = Depends(get_db), _: User = Depends(require_admin)):
    row = db.query(CompanySettings).first()
    if not (row and getattr(row, "failover_locked", False)):
        raise HTTPException(409, "Le serveur n'est pas verrouillé : lancez d'abord la préparation")
    newest = _newest_backup()
    try:
        path = backup.path_of(newest["name"])
    except backup.BackupError as exc:
        raise HTTPException(404, str(exc))
    return FileResponse(str(path), filename=path.name, media_type="application/octet-stream")


class ConfirmBody(BaseModel):
    new_server: str = Field(min_length=1, max_length=200)


@router.post("/confirm")
def confirm(payload: ConfirmBody, db: Session = Depends(get_db), _: User = Depends(require_admin)):
    row = db.query(CompanySettings).first()
    if not (row and getattr(row, "failover_locked", False)):
        raise HTTPException(409, "Le serveur n'est pas verrouillé")
    row.failover_new_server = payload.new_server.strip().rstrip("/")
    db.commit()
    return {"detail": "Nouvelle adresse enregistrée : les postes seront redirigés."}


class UnlockBody(BaseModel):
    confirm: str = ""


@router.post("/unlock")
def unlock(payload: UnlockBody, db: Session = Depends(get_db), _: User = Depends(require_admin)):
    if payload.confirm != "REPRENDRE":
        raise HTTPException(400, "Saisissez REPRENDRE pour confirmer")
    row = db.query(CompanySettings).first()
    if row is not None:
        row.failover_locked = False
        row.failover_new_server = ""
        db.commit()
    return {"detail": "Verrou retiré : ce serveur accepte de nouveau les écritures."}


@router.post("/standby-token")
def standby_token(db: Session = Depends(get_db), _: User = Depends(require_admin)):
    token = secrets.token_urlsafe(32)
    row = settings_row(db)
    row.failover_token_hash = hashlib.sha256(token.encode()).hexdigest()
    db.commit()
    return {"token": token, "detail": "Copiez ce jeton maintenant : il ne sera plus affiché."}


def _check_standby(token: str, db: Session):
    row = db.query(CompanySettings).first()
    expected = (row.failover_token_hash or "") if row else ""
    if not expected or hashlib.sha256(token.encode()).hexdigest() != expected:
        raise HTTPException(403, "Jeton de secours invalide")


@router.get("/standby/latest")
def standby_latest(token: str = "", db: Session = Depends(get_db)):
    _check_standby(token, db)
    if backup.IS_SQLITE:
        # Dedicated snapshot outside the shop's retention — a copy every
        # 15 minutes would otherwise erase the manual backups — refreshed at
        # most every SNAPSHOT_MIN_SECONDS so a token holder cannot keep the
        # server busy archiving.
        path = data_dir() / STANDBY_SOURCE
        age = time.time() - path.stat().st_mtime if path.exists() else None
        # A snapshot older than the last restore marker is a pre-restore
        # leftover: even inside the refresh window it must never be replicated,
        # or a standby promotion would reinstall the replaced database.
        marker = data_dir() / "last-restore.txt"
        try:
            stale = path.exists() and marker.exists() and path.stat().st_mtime < marker.stat().st_mtime
        except OSError:
            stale = False
        if age is None or age >= SNAPSHOT_MIN_SECONDS or stale:
            try:
                backup.snapshot_to(path)
            except Exception:
                logger.warning("Instantané de secours impossible", exc_info=True)
        if path.exists():
            return FileResponse(str(path), filename="easygest-secours.zip", media_type="application/octet-stream")
        logger.warning("Instantané de secours indisponible, repli sur les sauvegardes du magasin")
    newest = _newest_backup()
    try:
        path = backup.path_of(newest["name"])
    except backup.BackupError as exc:
        raise HTTPException(404, str(exc))
    return FileResponse(str(path), filename=path.name, media_type="application/octet-stream")


def _login(base: str, username: str, password: str) -> str:
    try:
        response = httpx.post(f"{base}/api/auth/login", json={"email": username, "password": password}, timeout=15)
    except httpx.HTTPError as exc:
        raise HTTPException(502, f"Ancien serveur injoignable : {exc}")
    if response.status_code != 200:
        raise HTTPException(502, "Connexion refusée par l'ancien serveur : vérifiez le nom d'utilisateur et le mot de passe")
    return response.json()["access_token"]


def _write_state(payload: dict):
    (data_dir() / STATE_FILE).write_text(json.dumps(payload), encoding="utf-8")


def _read_state() -> dict:
    path = data_dir() / STATE_FILE
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


class TakeoverBody(BaseModel):
    old_server: str = ""
    username: str = ""
    password: str = ""
    confirm: str = ""


@router.post("/takeover")
def takeover(payload: TakeoverBody, db: Session = Depends(get_db), _: User = Depends(require_admin)):
    """Download the locked principal's copy and schedule its restore locally."""
    if payload.confirm != "DEVENIR":
        raise HTTPException(400, "Saisissez DEVENIR pour confirmer")
    if not backup.IS_SQLITE:
        raise HTTPException(400, "La bascule concerne la base locale SQLite")
    base = payload.old_server.strip().rstrip("/")
    if not base:
        raise HTTPException(400, "Adresse de l'ancien serveur manquante")
    token = _login(base, payload.username, payload.password)
    headers = {"Authorization": f"Bearer {token}"}
    try:
        prep = httpx.post(f"{base}/api/network/failover/prepare", headers=headers, timeout=120)
    except httpx.HTTPError as exc:
        raise HTTPException(502, f"Préparation impossible : {exc}")
    if prep.status_code == 423:
        raise HTTPException(409, "L'ancien serveur est déjà verrouillé. S'il s'agit de cette bascule, reprenez le téléchargement ; sinon ne continuez pas.")
    if prep.status_code != 200:
        raise HTTPException(502, f"Préparation refusée ({prep.status_code}) : {prep.text[:200]}")
    try:
        package_response = httpx.get(f"{base}/api/network/failover/package", headers=headers, timeout=600)
    except httpx.HTTPError as exc:
        raise HTTPException(502, f"Téléchargement de la copie impossible : {exc}")
    if package_response.status_code != 200:
        raise HTTPException(502, "La copie n'a pas pu être téléchargée : vérifiez que l'ancien serveur est bien verrouillé par cette bascule")
    content = package_response.content
    try:
        report = backup.inspect_backup(content)
    except backup.BackupError as exc:
        raise HTTPException(502, f"Copie illisible : {exc}")
    if not report.get("compatible", True):
        raise HTTPException(400, "La copie provient d'une version plus récente : mettez EasyGest à jour sur ce poste d'abord")
    try:
        safety = backup.schedule_restore(content, db, "RESTAURER")
    except backup.BackupError as exc:
        raise HTTPException(500, str(exc))
    _write_state({"old_server": base, "username": payload.username,
                  "started_at": datetime.now(timezone.utc).isoformat()})
    return {
        "safety_backup": safety.name,
        "detail": "Copie installée. Fermez puis rouvrez EasyGest sur ce poste, puis revenez finaliser la bascule dans Réseau & postes.",
    }


class FinishBody(BaseModel):
    password: str = ""


@router.post("/takeover/finish")
def takeover_finish(payload: FinishBody, db: Session = Depends(get_db), user: User = Depends(require_admin)):
    """After the restart: tell the old server where the new principal lives."""
    state = _read_state()
    base = state.get("old_server", "")
    if not base:
        raise HTTPException(409, "Aucune bascule en cours sur ce poste")
    from .network import lan_ips
    ips = lan_ips()
    if not ips:
        raise HTTPException(500, "Aucune adresse réseau locale : la bascule ne peut pas être annoncée")
    own = f"http://{ips[0]}:8000"
    username = state.get("username") or user.name
    try:
        token = _login(base, username, payload.password)
        headers = {"Authorization": f"Bearer {token}"}
        response = httpx.post(f"{base}/api/network/failover/confirm", json={"new_server": own}, headers=headers, timeout=15)
        remote_ok = response.status_code == 200
    except HTTPException:
        remote_ok = False
    except httpx.HTTPError:
        remote_ok = False
    if remote_ok:
        (data_dir() / STATE_FILE).unlink(missing_ok=True)
    return {
        "new_server": own,
        "old_server_notified": remote_ok,
        "detail": ("Bascule terminée : les postes basculeront vers ce serveur."
                   if remote_ok else
                   "Bascule locale terminée, mais l'ancien serveur n'a pas pu être prévenu. "
                   "S'il redémarre, ouvrez Réseau & postes ici pour réessayer la notification."),
    }


class StandbyRestoreBody(BaseModel):
    confirm: str = ""


def standby_copies() -> list:
    directory = backup.backups_dir()
    if not directory.exists():
        return []
    copies = [p for p in directory.iterdir() if p.is_file() and p.name.startswith(STANDBY_PREFIX)]
    return sorted(copies, key=lambda p: p.stat().st_mtime, reverse=True)


@router.get("/standby/copies")
def standby_copy_list(_: User = Depends(require_admin)):
    return [{"name": p.name, "size": p.stat().st_size,
             "created_at": datetime.fromtimestamp(p.stat().st_mtime, timezone.utc).isoformat()}
            for p in standby_copies()]


@router.post("/takeover/from-standby")
def takeover_from_standby(payload: StandbyRestoreBody, db: Session = Depends(get_db), _: User = Depends(require_admin)):
    """Restore the newest standby copy when the principal cannot be reached anymore."""
    if payload.confirm != "DEVENIR":
        raise HTTPException(400, "Saisissez DEVENIR pour confirmer")
    copies = standby_copies()
    if not copies:
        raise HTTPException(404, "Aucune copie de secours sur ce poste")
    content = copies[0].read_bytes()
    try:
        report = backup.inspect_backup(content)
    except backup.BackupError as exc:
        raise HTTPException(502, f"Copie illisible : {exc}")
    if not report.get("compatible", True):
        raise HTTPException(400, "La copie provient d'une version plus récente : mettez EasyGest à jour sur ce poste d'abord")
    try:
        safety = backup.schedule_restore(content, db, "RESTAURER")
    except backup.BackupError as exc:
        raise HTTPException(500, str(exc))
    return {
        "safety_backup": safety.name,
        "copy": copies[0].name,
        "detail": "Copie de secours installée. Fermez puis rouvrez EasyGest : ce poste devient le serveur principal. "
                  "Si l'ancien serveur redémarre, n'y vendez plus : il contient d'anciennes données.",
    }


class StandbyConfigBody(BaseModel):
    enabled: bool = False
    server: str = ""
    token: str = ""


@router.get("/standby/config")
def standby_config(db: Session = Depends(get_db), _: User = Depends(require_admin)):
    row = db.query(CompanySettings).first()
    return {
        "enabled": bool(row and getattr(row, "standby_enabled", False)),
        "server": (row.standby_server or "") if row else "",
        "configured": bool(row and getattr(row, "standby_token", "")),
        "last_copy_at": (row.standby_last_copy_at.replace(tzinfo=timezone.utc).isoformat()
                         if row and getattr(row, "standby_last_copy_at", None) else None),
        "last_error": (row.standby_last_error or "") if row else "",
    }


@router.post("/standby/config")
def standby_config_save(payload: StandbyConfigBody, db: Session = Depends(get_db), _: User = Depends(require_admin)):
    row = settings_row(db)
    row.standby_enabled = payload.enabled
    row.standby_server = payload.server.strip().rstrip("/")
    if payload.token:
        row.standby_token = payload.token.strip()
    db.commit()
    return {"detail": "Configuration du poste de secours enregistrée."}


def standby_pull_once(factory=SessionLocal) -> bool:
    """One replication round; returns True when a copy was stored."""
    with factory() as db:
        row = db.query(CompanySettings).first()
        if not (row and getattr(row, "standby_enabled", False) and row.standby_server and getattr(row, "standby_token", "")):
            return False
        server, token = row.standby_server, row.standby_token
    try:
        response = httpx.get(f"{server}/api/network/failover/standby/latest",
                             params={"token": token}, timeout=300)
        if response.status_code != 200:
            raise backup.BackupError(f"serveur : {response.status_code}")
        content = response.content
        backup.inspect_backup(content)
        target = backup.backups_dir() / f"{STANDBY_PREFIX}{datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S')}.zip"
        backup.backups_dir().mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
        copies = standby_copies()
        for old in copies[STANDBY_KEEP:]:
            old.unlink(missing_ok=True)
        with factory() as db:
            row = db.query(CompanySettings).first()
            if row is not None:
                row.standby_last_copy_at = datetime.now(timezone.utc).replace(tzinfo=None)
                row.standby_last_error = ""
                db.commit()
        return True
    except Exception as exc:
        logger.warning("Copie de secours différée : %s", exc)
        try:
            with factory() as db:
                row = db.query(CompanySettings).first()
                if row is not None:
                    row.standby_last_error = str(exc)[:500]
                    db.commit()
        except Exception:
            logger.exception("État de secours non enregistré")
        return False


def start_standby_loop():
    if os.environ.get("VERCEL") == "1" or "unittest" in sys.modules or "pytest" in sys.modules or os.environ.get("PYTEST_CURRENT_TEST"):
        return

    def worker():
        while True:
            try:
                standby_pull_once()
            except Exception:
                logger.exception("Replication de secours indisponible")
            threading.Event().wait(STANDBY_INTERVAL)

    threading.Thread(target=worker, name="standby-replication", daemon=True).start()
