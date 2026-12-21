"""Push a read-only copy of the shop to the central server.

It lets the owner of a shop consult his sales from his phone, wherever he is,
without exposing the shop computer on the internet: the shop is the one that
calls out, and the phone reads the copy through the central API.

Nothing is ever read back from the central copy into the shop database.
"""

import json
import threading
import time
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException
from sqlalchemy.orm import Session

from . import licensing
from .database import SessionLocal
from .models import CompanySettings, Expense, OfflineEvent, Sale, SaleReturn, SupportRequest, User, MirrorExpenseDeletion
from .permissions import has_permission

# Window of sales kept on the central server for the phone.
MIRROR_DAYS = 120
MIRROR_LIMIT = 500

# Short pause before publishing a fresh sale: several receipts printed in a row
# then travel in a single call.
PUSH_DELAY_SECONDS = 2.0

_pending = threading.Lock()
_scheduled = False


# Rows re-sent below the cursor, so a late edit or a lost cursor never
# leaves the central copy stale. Above it, rows go oldest first: the cursor
# can then jump to the highest id sent without ever skipping one.
CURSOR_OVERLAP = 30

# Upper bound of catch-up batches replayed in one go after a central resync
# (a few hundred rows per batch, so this covers years of activity).
RESYNC_MAX_BATCHES = 600


def _delta_rows(db: Session, model, cursor: int):
    """Rows not copied yet (plus a small overlap), oldest first.

    Ascending id order matters: when the batch hits MIRROR_LIMIT the cursor
    still advances exactly to the last row sent — nothing in between is
    skipped, the remainder goes in the next push.
    """
    floor = max(0, cursor - CURSOR_OVERLAP)
    return (
        db.query(model)
        .filter(model.id > floor)
        .order_by(model.id.asc())
        .limit(MIRROR_LIMIT + CURSOR_OVERLAP)
        .all()
    )


def _sale_copy(sale) -> dict:
    seller = sale.created_by
    return {
        "reference": sale.reference,
        "operation_id": sale.client_id,
        "date": sale.date.isoformat() if sale.date else None,
        "total": sale.total or 0,
        "returned_total": sale.returned_total or 0,
        "status": sale.status or "",
        "payment_method": sale.payment_method or "",
        "customer": sale.customer.name if sale.customer else "",
        "seller": seller.name if seller else "",
        "seller_email": seller.email if seller else "",
        "items": [
            {
                "name": item.product_name,
                "quantity": item.quantity,
                "unit_price": item.unit_price,
                "subtotal": item.subtotal,
            }
            for item in sale.items
        ],
    }


def _sales(db: Session, cursor: int = 0) -> tuple[list[dict], int]:
    rows = _delta_rows(db, Sale, cursor)
    max_id = rows[-1].id if rows else cursor
    return [_sale_copy(sale) for sale in rows], max_id




def _with_parent_sales(sales: list[dict], return_rows) -> list[dict]:
    """Re-send the ticket of every return in the batch, however old it is.

    A return rewrites its ticket (returned amounts, cancellation): without
    this, a ticket copied long ago would keep its original amounts on the
    central mirror forever, while the phone already shows the credit note.
    """
    sent = {copy["reference"] for copy in sales}
    for credit in return_rows:
        parent = credit.sale
        if parent is not None and parent.reference not in sent:
            sales.append(_sale_copy(parent))
            sent.add(parent.reference)
    return sales

def _returns(db: Session, cursor: int = 0, include_rows: bool = False):
    rows = _delta_rows(db, SaleReturn, cursor)
    max_id = rows[-1].id if rows else cursor
    copies = []
    for credit in rows:
        seller = credit.created_by
        sale = credit.sale
        copies.append(
            {
                "reference": credit.reference,
                "sale_reference": sale.reference if sale else "",
                "date": credit.date.isoformat() if credit.date else None,
                "total": credit.total or 0,
                "reason": credit.reason or "",
                "customer": sale.customer.name if sale and sale.customer else "",
                "seller": seller.name if seller else "",
                "seller_email": seller.email if seller else "",
                "items": [
                    {
                        "name": item.product_name,
                        "quantity": item.quantity,
                        "unit_price": item.unit_price,
                        "subtotal": item.subtotal,
                    }
                    for item in credit.items
                ],
            }
        )
    if include_rows:
        return copies, max_id, rows
    return copies, max_id


def _expenses(db: Session, cursor: int = 0) -> tuple[list[dict], int]:
    rows = _delta_rows(db, Expense, cursor)
    max_id = rows[-1].id if rows else cursor
    return [
        {
            "remote_id": row.id,
            "date": row.date.isoformat() if row.date else None,
            "label": row.label or "",
            "category": row.category or "",
            "amount": row.amount or 0,
            "seller": row.created_by.name if row.created_by else "",
            "seller_email": row.created_by.email if row.created_by else "",
        }
        for row in rows
    ], max_id


def _users(db: Session) -> list[dict]:
    return [
        {
            "email": user.email,
            "name": user.name,
            "role": user.role or "",
            "hashed_password": user.hashed_password,
            "is_active": bool(user.is_active),
            "cash_permissions": [key for key in ("soldes_consulter", "clotures_consulter", "caisse_z", "tresorerie_consulter", "versements_gerer", "versements_valider", "depenses_gerer", "caisse_operations", "recette_enregistrer", "paie_payer", "rapports_financiers", "rapports_exporter")
                                 if has_permission(db, user, key)],
        }
        for user in db.query(User).all()
    ]


def _cash_balances(db: Session) -> dict:
    from .routers import cash
    from .treasury_snapshot import snapshot

    now = datetime.now(timezone.utc)
    sessions = []
    for user in db.query(User).all():
        session = cash.current_session(db, user) or cash.day_session(db, user)
        if session is None:
            continue
        try:
            report = cash.session_amounts(db, session)
            expected = report.expected_cash
        except (HTTPException, ValueError, TypeError):
            expected = None
            report = None
        sessions.append({
            "id": session.id,
            "key": f"{user.email.lower()}:{session.id}:{session.opened_at.isoformat()}",
            "seller_email": user.email.lower(), "closed": session.closed_at is not None,
            "expected_cash": expected,
            "kept_balance": report.kept_balance if report else None,
            "remitted_amount": report.remitted_amount if report else None,
            "mobile_money_to_cash": report.mobile_money_to_cash if report else False,
            **{field: getattr(report, field) if report else None for field in (
                "cash_sales", "mobile_money_sales", "expenses_total", "refunds_total", "entries_total", "exits_total")},
            "other_sales": report.other_sales - report.mobile_money_sales if report else None,
        })
    return {"day": now.date().isoformat(), "generated_at": now.isoformat(), "sessions": sessions, "treasury": snapshot(db, sessions)}


def _support_requests(db: Session) -> list[dict]:
    """Help requests to mirror in the owner's « Suggestions et critiques »."""
    return [
        {
            "local_id": row.id,
            "name": row.name,
            "email": row.email,
            "subject": row.subject,
            "category": row.category,
            "message": row.message,
            "created_at": row.created_at.isoformat() if row.created_at else None,
        }
        for row in db.query(SupportRequest)
        .order_by(SupportRequest.created_at.desc())
        .limit(500)
    ]


def push(db: Session) -> dict:
    """Send accounts and recent sales; returns the shop's phone code.

    When the central copy was rebuilt empty (new database), it answers
    ``resync`` and the cursors are rewound so the whole 120-day window is
    replayed, batch after batch, until the copy catches up.
    """
    answer = _push_once(db)
    if not answer.get("resync"):
        return answer
    cursors = db.query(CompanySettings).first()
    if cursors is None:
        return answer
    cursors.mirror_sale_cursor = 0
    cursors.mirror_return_cursor = 0
    cursors.mirror_expense_cursor = 0
    db.commit()
    for _ in range(RESYNC_MAX_BATCHES):
        before = (cursors.mirror_sale_cursor, cursors.mirror_return_cursor, cursors.mirror_expense_cursor)
        answer = _push_once(db)
        position = (cursors.mirror_sale_cursor, cursors.mirror_return_cursor, cursors.mirror_expense_cursor)
        if position == before:
            # The copy caught up: nothing advanced any more. Tell the central
            # server so it drops its resync request — one last batch marked
            # resync_done, small because the cursors already sit at the top.
            answer = _push_once(db, resync_done=True)
            break
        time.sleep(0.2)
    return answer


def _push_once(db: Session, resync_done: bool = False) -> dict:
    row = licensing.state(db)
    if row is None or not row.token:
        raise licensing.CentralError("Cette installation n'est pas enregistrée.")
    base = (row.central_url or licensing.central_url()).rstrip("/")
    if not base:
        raise licensing.CentralError("Adresse du serveur central manquante")
    company = db.query(CompanySettings).first()
    # Operations the phone queued for this shop: apply them to the real
    # database (same rules as the desktop app) before pushing fresh data.
    from . import mobile_ops

    try:
        mobile_ops.process_pending(db)
    except Exception as exc:  # noqa: BLE001 - best effort, never blocks sync
        print(f"Opérations mobiles : {exc}")
    exclusions = []
    for event in db.query(OfflineEvent).filter_by(state="reviewed", kind="sale").filter(
        ~db.query(Sale.id).filter(Sale.client_id == OfflineEvent.id).exists()
    ).order_by(OfflineEvent.received_at).all():
        result = json.loads(event.result)
        if not result.get("central_exclusion_acked"):
            review = json.loads(event.resolution)[-1]
            exclusions.append((event, {"operation_id": event.id, "actor_id": review["actor_id"], "reason": review["reason"], "reviewed_at": review["at"], "event_hash": event.hash}))
            if len(exclusions) == 200:
                break
    cursors = db.query(CompanySettings).first()
    sale_cursor = cursors.mirror_sale_cursor if cursors and cursors.mirror_sale_cursor else 0
    return_cursor = cursors.mirror_return_cursor if cursors and cursors.mirror_return_cursor else 0
    expense_cursor = cursors.mirror_expense_cursor if cursors and cursors.mirror_expense_cursor else 0
    # First push after the upgrade: start where the old 120-day window started,
    # so the phone keeps exactly the history it used to see — then the cursor
    # walks forward, a few hundred rows per push.
    from sqlalchemy import func as _func
    since = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(days=MIRROR_DAYS)

    def _initial_cursor(model):
        first = db.query(_func.min(model.id)).filter(model.date >= since).scalar()
        if first is None:
            # Nothing inside the window: the table is empty or dormant, so the
            # copy starts at the newest row instead of replaying the whole history.
            return db.query(_func.max(model.id)).scalar() or 0
        return max(0, first - 1)

    if sale_cursor == 0:
        sale_cursor = _initial_cursor(Sale)
    if return_cursor == 0:
        return_cursor = _initial_cursor(SaleReturn)
    if expense_cursor == 0:
        expense_cursor = _initial_cursor(Expense)
    sales, sale_max = _sales(db, sale_cursor)
    returns, return_max, return_rows = _returns(db, return_cursor, include_rows=True)
    sales = _with_parent_sales(sales, return_rows)
    expenses, expense_max = _expenses(db, expense_cursor)
    answer = licensing._post(  # noqa: SLF001 - same module family
        f"{base}/api/central/public/mirror",
        {
            "installation_uid": row.installation_uid,
            "token": row.token,
            "users": _users(db),
            "sales": sales,
            "offline_exclusions": [payload for _, payload in exclusions],
            "returns": returns,
            "expenses": expenses,
            "expense_deletions": [row.remote_id for row in db.query(MirrorExpenseDeletion).all()],
            "support_requests": _support_requests(db),
            "cash_balances": _cash_balances(db),
            # Magasin identity, so the console can name each installation.
            "shop_name": (company.name if company else "") or "",
            "city": (company.city if company else "") or "",
            "address": (company.address if company else "") or "",
            "resync_done": resync_done,
        },
    )
    accepted = answer.get("excluded_operations", [])
    for event, _ in exclusions:
        if event.id in accepted:
            result = json.loads(event.result)
            result["central_exclusion_acked"] = True
            event.result = json.dumps(result, ensure_ascii=False)
    # The copy left the shop: the next push only carries rows after these.
    # Only written after a successful answer, so a network outage loses nothing.
    acked = set(answer.get("expense_deletions_acked", []))
    if acked:
        db.query(MirrorExpenseDeletion).filter(MirrorExpenseDeletion.remote_id.in_(acked)).delete(synchronize_session=False)
    if cursors is not None:
        cursors.mirror_sale_cursor = max(sale_max, sale_cursor)
        cursors.mirror_return_cursor = max(return_max, return_cursor)
        cursors.mirror_expense_cursor = max(expense_max, expense_cursor)
    db.commit()
    return answer


def push_quietly(db: Session) -> None:
    """Background copy: a network outage must never disturb the counter."""
    try:
        push(db)
    except Exception as exc:  # noqa: BLE001 - best effort only
        print(f"Copie distante impossible : {exc}")


def _publish_soon() -> None:
    global _scheduled

    time.sleep(PUSH_DELAY_SECONDS)
    with _pending:
        _scheduled = False
    db = SessionLocal()
    try:
        if licensing.effective(db).allows("synchronisation"):
            push_quietly(db)
    except Exception as exc:  # noqa: BLE001 - best effort only
        print(f"Copie distante impossible : {exc}")
    finally:
        db.close()


def schedule() -> None:
    """Publish just after a sale, so the phone shows it within seconds.

    Waiting for the periodic loop meant up to ten minutes; the copy now leaves
    on its own thread and a network outage never delays the counter.
    """
    global _scheduled

    with _pending:
        if _scheduled:
            return
        _scheduled = True
    threading.Thread(target=_publish_soon, daemon=True).start()
