import logging
import os
import sys
import threading
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from sqlalchemy import or_, update

from . import offline_store, remote_sales
from .database import SessionLocal
from .models import CashSession, OfflineEvent, OfflineSession, User
from .offline_ingest import LOCK
from .routers.cash import _close_session, session_amounts
from .schemas import CashSessionClose

logger = logging.getLogger(__name__)


def _utc(value):
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


def _due(session, user, now, zone):
    local = now.astimezone(zone)
    day = session.business_day or _utc(session.opened_at).astimezone(zone).date().isoformat()
    if day >= local.date().isoformat() and local.hour < 23:
        return False
    if user.logged_out_at is not None and (user.last_activity_at is None or _utc(user.logged_out_at) >= _utc(user.last_activity_at)):
        return True
    last_activity = max(_utc(session.opened_at), _utc(user.last_activity_at or session.opened_at))
    return now - last_activity >= timedelta(minutes=30)


def _pending(db, session):
    mappings = db.query(OfflineSession).filter(OfflineSession.user_id == session.opened_by_id,
        or_(OfflineSession.cash_session_id == session.id, OfflineSession.cash_session_id.is_(None))).all()
    if any(row.status != "reviewed" and (row.status == "pending" or row.cash_session_id is None) for row in mappings):
        return True
    mapping_ids = [row.id for row in mappings]
    if db.query(OfflineEvent.id).filter(OfflineEvent.user_id == session.opened_by_id,
        OfflineEvent.state.notin_(["applied", "reviewed"]),
        or_(OfflineEvent.session_id.in_(mapping_ids), ~OfflineEvent.session_id.in_(db.query(OfflineSession.id)))).first():
        return True
    return offline_store.local_events_pending()


def close_due_sessions(factory=SessionLocal, now=None):
    now = _utc(now or datetime.now(timezone.utc))
    zone = ZoneInfo(os.environ.get("EASYGEST_TIMEZONE", "Africa/Abidjan"))
    closed = []
    with factory() as db:
        ids = [row.id for row in db.query(CashSession.id).filter(CashSession.closed_at.is_(None)).all()]
    for session_id in ids:
        try:
            with LOCK, factory() as db:
                locked = db.execute(update(CashSession).where(CashSession.id == session_id,
                    CashSession.closed_at.is_(None)).values(note=CashSession.note))
                if not locked.rowcount:
                    continue
                session = db.get(CashSession, session_id)
                user = db.query(User).filter(User.id == session.opened_by_id).with_for_update().first()
                if user is None or session.opened_at is None or not _due(session, user, now, zone) or _pending(db, session):
                    continue
                totals = session_amounts(db, session)
                note = "\n".join(part for part in [session.note, "Fermeture automatique – non comptée (système)"] if part)
                _close_session(db, session, CashSessionClose(closing_balance=totals.expected_cash, note=note), user,
                               automatic=True, totals=totals)
                db.commit()
                closed.append(session_id)
        except Exception:
            logger.exception("Clôture automatique différée pour la caisse %s", session_id)
    if closed:
        remote_sales.schedule()
    return closed


def start():
    if os.environ.get("VERCEL") == "1" or "unittest" in sys.modules or "pytest" in sys.modules or os.environ.get("PYTEST_CURRENT_TEST"):
        return

    def worker():
        while True:
            try:
                close_due_sessions()
            except Exception:
                logger.exception("Clôture automatique indisponible")
            threading.Event().wait(300)

    threading.Thread(target=worker, name="automatic-till-close", daemon=True).start()
