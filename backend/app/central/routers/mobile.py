"""Remote consultation of the sales from a phone, through the central server.

A shop pushes a read-only copy of its accounts and of its recent sales
(``/api/central/public/mirror``); the phone signs in here with the very same
password as at the counter and reads that copy. The shop computer therefore
never has to be reachable from the internet, and the phone never reaches a
shop database.
"""

import json
import secrets
from datetime import date, datetime, time, timedelta, timezone
from typing import Literal

from fastapi import APIRouter, Depends, Header, HTTPException
from jose import JWTError, jwt
from pydantic import BaseModel
from sqlalchemy.orm import Session
from sqlalchemy import func

from ... import updater
from ...version import is_newer
from ..database import get_db
from ..models import (
    Client,
    Installation,
    MirrorExpense,
    MirrorReturn,
    MirrorSale,
    MirrorUser,
    MobileOperation,
    utcnow,
)
from ..security import ALGORITHM, session_key, verify_password

router = APIRouter(prefix="/api/central/mobile", tags=["central-mobile"])

# Un an : l'utilisateur reste connecté jusqu'à ce qu'il se déconnecte lui-même.
SESSION_HOURS = 8760
# Roles seeing every ticket; anybody else only reads their own sales.
FULL_VIEW_ROLES = {"admin", "administrateur", "gestionnaire", "manager"}


def mobile_code(db: Session, client: Client) -> str:
    """Short code identifying the shop on the phone, created on demand."""
    if client.mobile_code:
        return client.mobile_code
    while True:
        code = "".join(secrets.choice("ACDEFGHJKLMNPQRTUVWXY3479") for _ in range(6))
        if not db.query(Client).filter(Client.mobile_code == code).first():
            break
    client.mobile_code = code
    db.commit()
    return code


class MobileLogin(BaseModel):
    code: str
    email: str
    password: str


class MobileSession(BaseModel):
    token: str
    company: str
    name: str
    role: str
    full_view: bool


def _token(user: MirrorUser, client: Client) -> str:
    expire = datetime.now(timezone.utc) + timedelta(hours=SESSION_HOURS)
    return jwt.encode(
        {
            "sub": str(user.id),
            "cid": client.id,
            "scope": "mobile",
            "exp": expire,
        },
        session_key(),
        algorithm=ALGORITHM,
    )


def current_mobile(
    authorization: str = Header(default=""), db: Session = Depends(get_db)
) -> tuple[MirrorUser, Client]:
    invalid = HTTPException(status_code=401, detail="Session expirée")
    token = authorization[7:] if authorization.lower().startswith("bearer ") else ""
    if not token:
        raise invalid
    try:
        payload = jwt.decode(token, session_key(), algorithms=[ALGORITHM])
    except JWTError:
        raise invalid
    if payload.get("scope") != "mobile":
        raise invalid
    user = (
        db.query(MirrorUser).filter(MirrorUser.id == int(payload.get("sub", 0))).first()
    )
    client = db.query(Client).filter(Client.id == payload.get("cid")).first()
    if user is None or client is None or not user.is_active:
        raise invalid
    if user.client_id != client.id:
        raise invalid
    return user, client


@router.post("/login", response_model=MobileSession)
def login(payload: MobileLogin, db: Session = Depends(get_db)):
    code = payload.code.strip().upper()
    client = db.query(Client).filter(Client.mobile_code == code).first()
    email = payload.email.strip().lower()
    user = (
        db.query(MirrorUser)
        .filter(MirrorUser.client_id == client.id, MirrorUser.email == email)
        .first()
        if client
        else None
    )
    if (
        client is None
        or user is None
        or not user.is_active
        or not user.hashed_password
        or not verify_password(payload.password, user.hashed_password)
    ):
        raise HTTPException(status_code=401, detail="Code, e-mail ou mot de passe incorrect")
    return MobileSession(
        token=_token(user, client),
        company=client.company,
        name=user.name or user.email,
        role=user.role or "",
        full_view=(user.role or "").lower() in FULL_VIEW_ROLES,
    )


def _visible(db: Session, user: MirrorUser, client: Client):
    query = db.query(MirrorSale).filter(MirrorSale.client_id == client.id, MirrorSale.excluded.isnot(True))
    if (user.role or "").lower() not in FULL_VIEW_ROLES:
        query = query.filter(MirrorSale.seller_email == user.email)
    return query


def _visible_expenses(db: Session, user: MirrorUser, client: Client):
    query = db.query(MirrorExpense).filter(MirrorExpense.client_id == client.id)
    if (user.role or "").lower() not in FULL_VIEW_ROLES:
        query = query.filter(MirrorExpense.seller_email == user.email)
    return query


def _visible_returns(db: Session, user: MirrorUser, client: Client):
    query = db.query(MirrorReturn).filter(MirrorReturn.client_id == client.id)
    if (user.role or "").lower() not in FULL_VIEW_ROLES:
        query = query.filter(MirrorReturn.seller_email == user.email)
    return query


def _period_query(query, model, date_from=None, date_to=None, days=None):
    if date_from and date_to and date_from > date_to:
        raise HTTPException(422, "La date de début doit précéder la date de fin")
    if date_from is None and date_to is None and days is not None:
        date_from = (utcnow() - timedelta(days=days - 1)).date()
    if date_from:
        query = query.filter(model.date >= datetime.combine(date_from, time.min))
    if date_to:
        query = query.filter(model.date <= datetime.combine(date_to, time.max))
    return query


@router.get("/sales")
def sales(
    search: str = "",
    limit: int = 100,
    session: tuple[MirrorUser, Client] = Depends(current_mobile),
    db: Session = Depends(get_db),
    date_from: date | None = None,
    date_to: date | None = None,
    sort: Literal["asc", "desc"] = "desc",
):
    user, client = session
    query = _visible(db, user, client)
    text = search.strip().lower()
    if text:
        like = f"%{text}%"
        query = query.filter(
            MirrorSale.reference.ilike(like) | MirrorSale.customer.ilike(like)
        )
    query = _period_query(query, MirrorSale, date_from, date_to)
    rows = query.order_by(MirrorSale.date.asc() if sort == "asc" else MirrorSale.date.desc(), MirrorSale.id).limit(max(1, min(limit, 500))).all()
    return [
        {
            "reference": row.reference,
            "provisional": bool(row.provisional),
            "date": row.date.isoformat() if row.date else "",
            "total": row.total,
            "returned_total": row.returned_total or 0,
            "net_total": (row.total or 0) - (row.returned_total or 0),
            "status": row.status,
            "payment_method": row.payment_method,
            "customer": row.customer,
            "seller": row.seller,
            "items": json.loads(row.items or "[]"),
        }
        for row in rows
    ]


def _expected_cash(db: Session, user: MirrorUser, client: Client, today, required_uids, field="expected_cash"):
    try:
        permissions = json.loads(user.cash_permissions or "[]")
    except (ValueError, TypeError):
        return None
    if "soldes_consulter" not in permissions:
        return None
    full_view = (user.role or "").lower() in FULL_VIEW_ROLES
    available, sessions = set(), {}
    for installation in db.query(Installation).filter(Installation.client_id == client.id).all():
        try:
            snapshot = json.loads(installation.cash_balances or "{}")
            if snapshot.get("day") != today.isoformat():
                continue
            available.add(installation.uid)
            for row in snapshot.get("sessions", []):
                own = row["seller_email"].lower() == user.email.lower()
                if not full_view and not own:
                    continue
                if not own and "clotures_consulter" not in permissions:
                    return None
                if row.get("closed") and not ("clotures_consulter" in permissions or (own and "caisse_z" in permissions)):
                    return None
                previous = sessions.get(row["key"])
                timestamp = snapshot["generated_at"]
                if previous is None or timestamp > previous[0]:
                    sessions[row["key"]] = (timestamp, row.get(field))
        except (ValueError, TypeError, AttributeError, KeyError):
            return None
    if not required_uids.issubset(available) or not sessions or any(row[1] is None for row in sessions.values()):
        return None
    return sum(row[1] for row in sessions.values())


@router.get("/returns")
def returns(
    limit: int = 100,
    session: tuple[MirrorUser, Client] = Depends(current_mobile),
    db: Session = Depends(get_db),
    date_from: date | None = None,
    date_to: date | None = None,
    sort: Literal["asc", "desc"] = "desc",
):
    """Credit notes of the shop, with the same visibility rules as sales."""
    user, client = session
    query = _visible_returns(db, user, client)
    query = _period_query(query, MirrorReturn, date_from, date_to)
    rows = query.order_by(MirrorReturn.date.asc() if sort == "asc" else MirrorReturn.date.desc(), MirrorReturn.id).limit(max(1, min(limit, 500))).all()
    return [
        {
            "reference": row.reference,
            "sale_reference": row.sale_reference,
            "date": row.date.isoformat() if row.date else "",
            "total": row.total,
            "reason": row.reason,
            "customer": row.customer,
            "seller": row.seller,
            "items": json.loads(row.items or "[]"),
        }
        for row in rows
    ]


@router.get("/team")
def team(
    session: tuple[MirrorUser, Client] = Depends(current_mobile),
    db: Session = Depends(get_db),
):
    """Accounts of the shop, with what each of them sold."""
    user, client = session
    if (user.role or "").lower() not in FULL_VIEW_ROLES:
        raise HTTPException(status_code=403, detail="Accès réservé à la direction")
    sales = db.query(MirrorSale).filter(MirrorSale.client_id == client.id, MirrorSale.excluded.isnot(True)).all()
    rows = (
        db.query(MirrorUser)
        .filter(MirrorUser.client_id == client.id)
        .order_by(MirrorUser.name)
        .all()
    )
    return [
        {
            "email": row.email,
            "name": row.name or row.email,
            "role": row.role or "",
            "is_active": bool(row.is_active),
            "sales_count": sum(1 for s in sales if s.seller_email == row.email),
            "sales_total": sum(
                s.total or 0 for s in sales if s.seller_email == row.email
            ),
        }
        for row in rows
    ]


@router.get("/accounting")
def accounting(
    days: int = 7,
    session: tuple[MirrorUser, Client] = Depends(current_mobile),
    db: Session = Depends(get_db),
    date_from: date | None = None,
    date_to: date | None = None,
    sort: Literal["asc", "desc"] = "asc",
):
    """Figures of the shop for the phone: days, payments, best sellers."""
    user, client = session
    span = max(1, min(days, 60))
    rows = _period_query(_visible(db, user, client), MirrorSale, date_from, date_to, span).all()
    refunds = _period_query(_visible_returns(db, user, client), MirrorReturn, date_from, date_to, span).all()

    per_day: dict[str, dict[str, float]] = {}
    per_payment: dict[str, dict[str, float]] = {}
    per_product: dict[str, dict[str, float]] = {}
    for row in rows:
        if not row.date:
            continue
        day = per_day.setdefault(
            row.date.date().isoformat(), {"total": 0.0, "count": 0.0}
        )
        day["total"] += row.total or 0
        day["count"] += 1
        payment = per_payment.setdefault(
            row.payment_method or "Non précisé", {"total": 0.0, "count": 0.0}
        )
        payment["total"] += row.total or 0
        payment["count"] += 1
        for item in json.loads(row.items or "[]"):
            product = per_product.setdefault(
                str(item.get("name", "")), {"quantity": 0.0, "total": 0.0}
            )
            product["quantity"] += float(item.get("quantity") or 0)
            product["total"] += float(item.get("subtotal") or 0)

    gross_total = sum(value["total"] for value in per_day.values())
    for row in refunds:
        if not row.date:
            continue
        day = per_day.setdefault(row.date.date().isoformat(), {"total": 0.0, "count": 0.0})
        day["total"] -= row.total or 0
    best = sorted(per_product.items(), key=lambda pair: -pair[1]["total"])[:10]
    return {
        "days": [
            {"day": key, "total": value["total"], "count": int(value["count"])}
            for key, value in sorted(per_day.items(), reverse=sort == "desc")
        ],
        "payments": [
            {"method": key, "total": value["total"], "count": int(value["count"])}
            for key, value in sorted(per_payment.items(), key=lambda p: -p[1]["total"])
        ],
        "products": [
            {"name": name, "quantity": value["quantity"], "total": value["total"]}
            for name, value in best
        ],
        "period_total": sum(value["total"] for value in per_day.values()),
        "period_count": int(sum(value["count"] for value in per_day.values())),
        "gross_total": gross_total,
        "returns_total": sum(row.total or 0 for row in refunds),
    }


@router.get("/expenses")
def expenses(
    days: int = 30,
    session: tuple[MirrorUser, Client] = Depends(current_mobile),
    db: Session = Depends(get_db),
    date_from: date | None = None,
    date_to: date | None = None,
    sort: Literal["asc", "desc"] = "desc",
    limit: int = 500,
    offset: int = 0,
):
    """Shop expenses readable from the phone."""
    user, client = session
    span = max(1, min(days, 120))
    query = _period_query(_visible_expenses(db, user, client), MirrorExpense, date_from, date_to, span)
    count = query.count()
    rows = (
        query.order_by(MirrorExpense.date.asc() if sort == "asc" else MirrorExpense.date.desc(), MirrorExpense.id)
        .offset(max(0, offset)).limit(max(1, min(limit, 500)))
        .all()
    )
    items = [
        {
            "date": row.date.isoformat() if row.date else None,
            "label": row.label,
            "category": row.category,
            "amount": row.amount or 0,
            "seller": row.seller,
        }
        for row in rows
        if row.date
    ]
    return {
        "items": items,
        "total": (query.with_entities(func.coalesce(func.sum(MirrorExpense.amount), 0)).scalar()
                  if date_from is not None or date_to is not None else sum(item["amount"] for item in items)),
        "count": count,
        "has_more": max(0, offset) + len(items) < count,
    }


@router.get("/about")
def about(
    session: tuple[MirrorUser, Client] = Depends(current_mobile),
    db: Session = Depends(get_db),
):
    """Shop identity and the text the owner writes from his console."""
    _, client = session
    installation = (
        db.query(Installation)
        .filter(Installation.client_id == client.id)
        .order_by(Installation.last_seen.desc().nullslast())
        .first()
    )
    return {
        "company": client.company,
        "manager": client.manager or "",
        "phone": client.phone or "",
        "email": client.email or "",
        "address": client.address or "",
        "city": client.city or "",
        "about": client.about or "",
        "version": installation.version if installation else "",
    }


@router.get("/summary")
def summary(
    session: tuple[MirrorUser, Client] = Depends(current_mobile),
    db: Session = Depends(get_db),
):
    user, client = session
    rows = _visible(db, user, client).all()
    refunds = _visible_returns(db, user, client).all()
    now = utcnow()
    today = now.date()
    def _day(row):
        return row.date.date() if row.date else None

    day_rows = [row for row in rows if _day(row) == today]
    month_rows = [
        row
        for row in rows
        if row.date and row.date.year == now.year and row.date.month == now.month
    ]
    day_refunds = [row for row in refunds if _day(row) == today]
    month_refunds = [row for row in refunds
                     if row.date and row.date.year == now.year and row.date.month == now.month]
    day_gross = sum(row.total or 0 for row in day_rows)
    month_gross = sum(row.total or 0 for row in month_rows)
    day_returns = sum(row.total or 0 for row in day_refunds)
    month_returns = sum(row.total or 0 for row in month_refunds)
    installation = (
        db.query(Installation)
        .filter(Installation.client_id == client.id)
        .order_by(Installation.last_seen.desc().nullslast())
        .first()
    )
    return {
        "company": client.company,
        "today_total": day_gross - day_returns,
        "today_gross_total": day_gross,
        "today_returns_total": day_returns,
        "today_returns_count": len(day_refunds),
        "today_count": len(day_rows),
        "today_expected_cash": _expected_cash(db, user, client, today,
            {row.installation_uid for row in day_rows + day_refunds if row.installation_uid}),
        "today_remaining_cash": _expected_cash(db, user, client, today,
            {row.installation_uid for row in day_rows + day_refunds if row.installation_uid}, "kept_balance"),
        "today_remitted_cash": _expected_cash(db, user, client, today,
            {row.installation_uid for row in day_rows + day_refunds if row.installation_uid}, "remitted_amount"),
        "today_cash_detail": {field: _expected_cash(db, user, client, today,
            {row.installation_uid for row in day_rows + day_refunds if row.installation_uid}, field)
            for field in ("cash_sales", "mobile_money_sales", "other_sales", "expenses_total", "refunds_total",
                "entries_total", "exits_total", "mobile_money_to_cash")},
        "month_total": month_gross - month_returns,
        "month_gross_total": month_gross,
        "month_returns_total": month_returns,
        "month_returns_count": len(month_refunds),
        "month_count": len(month_rows),
        "sales_count": len(rows),
        "last_sync": installation.last_sync.isoformat()
        if installation and installation.last_sync
        else "",
    }


class MobileUpdateOut(BaseModel):
    current_version: str = ""
    latest_version: str = ""
    available: bool = False
    download_url: str = ""
    notes: str = ""
    error: str = ""


@router.get("/update", response_model=MobileUpdateOut)
def mobile_update(
    session: tuple[MirrorUser, Client] = Depends(current_mobile),
    db: Session = Depends(get_db),
):
    """Latest published release, for the update banner on the phone.

    The page is served by the server itself, so once EasyGest is updated on
    the computer the phone picks the new version by itself — the banner is a
    pointer that an update exists, with a link to the release (APK asset when
    one is published under ``EasyGest.apk``, the release page otherwise).
    """
    _, client = session
    installations = (
        db.query(Installation)
        .filter(Installation.client_id == client.id)
    )
    recent = installations.filter(Installation.last_seen >= datetime.now(timezone.utc) - timedelta(days=30)).all()
    current = ""
    for installation in recent or installations.all():
        if not current or is_newer(installation.version or "", current):
            current = installation.version or ""
    try:
        release = updater.latest_release()
    except updater.UpdateError as exc:
        return MobileUpdateOut(
            current_version=current, error=friendly_update_error(exc)
        )
    apk_url = updater.DOWNLOAD_URL.format(
        repo=updater._repo(), tag=release.version, asset="EasyGest.apk"
    )
    # Older releases ship no APK asset: pointing the phone at that address was
    # a raw GitHub 404. Fall back on the release page, which always exists.
    if not updater.asset_url_exists(apk_url):
        apk_url = (
            f"https://github.com/{updater._repo()}"
            f"/releases/tag/{release.version}"
        )
    return MobileUpdateOut(
        current_version=current,
        latest_version=release.version,
        available=is_newer(release.version, current) if current else False,
        download_url=apk_url,
        notes=release.notes,
    )


def friendly_update_error(exc: Exception) -> str:
    text = str(exc)
    if "403" in text or "429" in text:
        return "Trop de requêtes vers GitHub, réessayez plus tard."
    return f"Vérification impossible : {text}"


# ---------- Write operations relayed to the shop ----------

# Operations accepted from the phone. Kinds marked "management" require a
# management role even to be queued; for the rest, the shop re-checks the
# caller's real permission when applying — the exact same rules as Windows.
OPERATION_KINDS = {
    "return_create",
    "expense_create",
    "expense_delete",
    "deposit_create",
    "payslip_create",
    "cash_movement_create",
    "withdrawal_create",
    "transfer_create",
    "advance_create",
    "till_close",
}
MANAGEMENT_ONLY = {"payslip_create", "expense_delete", "till_close"}


class OperationIn(BaseModel):
    remote_id: str
    kind: str
    payload: dict = {}
    installation_uid: str = ""


@router.post("/operations", status_code=201)
def create_operation(
    payload: OperationIn,
    session: tuple[MirrorUser, Client] = Depends(current_mobile),
    db: Session = Depends(get_db),
):
    """Queue a shop operation sent from the phone (applied by the shop)."""
    user, client = session
    kind = payload.kind.strip()
    if kind not in OPERATION_KINDS:
        raise HTTPException(status_code=400, detail="Opération inconnue")
    role = (user.role or "").strip().lower()
    if kind in MANAGEMENT_ONLY and role not in FULL_VIEW_ROLES:
        raise HTTPException(status_code=403, detail="Droit insuffisant")
    remote_id = payload.remote_id.strip()
    if not remote_id:
        raise HTTPException(status_code=400, detail="remote_id manquant")
    existing = (
        db.query(MobileOperation)
        .filter(
            MobileOperation.client_id == client.id,
            MobileOperation.remote_id == remote_id,
        )
        .first()
    )
    if existing:
        if existing.created_by_email != user.email:
            raise HTTPException(403, "Opération d'un autre utilisateur")
        if existing.kind != kind or json.loads(existing.payload or "{}") != payload.payload:
            raise HTTPException(409, "Identifiant déjà utilisé pour une autre opération")
        return {"id": existing.id, "status": existing.status, "detail": existing.detail}

    installations = db.query(Installation).filter(Installation.client_id == client.id)
    if payload.installation_uid:
        installations = installations.filter(Installation.uid == payload.installation_uid)
    installation = installations.first()
    if payload.installation_uid and installation is None:
        raise HTTPException(404, "Magasin introuvable")
    op = MobileOperation(
        client_id=client.id,
        installation_uid=installation.uid if installation else "",
        remote_id=remote_id,
        kind=kind,
        payload=json.dumps(payload.payload, ensure_ascii=False),
        created_by_email=user.email,
        created_by_name=user.name,
    )
    db.add(op)
    db.commit()
    return {"id": op.id, "status": "pending"}


@router.get("/operations")
def list_operations(
    session: tuple[MirrorUser, Client] = Depends(current_mobile),
    db: Session = Depends(get_db),
):
    """Statuses of the operations this user sent (pending/applied/rejected)."""
    user, client = session
    query = db.query(MobileOperation).filter(MobileOperation.client_id == client.id)
    if (user.role or "").lower() not in FULL_VIEW_ROLES:
        query = query.filter(MobileOperation.created_by_email == user.email)
    rows = (
        query
        .order_by(MobileOperation.created_at.desc())
        .limit(50)
        .all()
    )
    return [
        {
            "id": row.id,
            "remote_id": row.remote_id,
            "kind": row.kind,
            "status": row.status,
            "detail": row.detail or "",
            "created_at": row.created_at.isoformat() if row.created_at else None,
        }
        for row in rows
    ]


@router.get("/treasury")
def treasury(date_from: date | None = None, date_to: date | None = None,
             sort: Literal["asc", "desc"] = "desc", installation_uid: str = "",
             session: tuple[MirrorUser, Client] = Depends(current_mobile), db: Session = Depends(get_db)):
    from ...treasury_report import report
    user, client = session
    installations = db.query(Installation).filter(Installation.client_id == client.id).order_by(Installation.last_seen.desc())
    stores = installations.all()
    installation = next((row for row in stores if row.uid == installation_uid), None) if installation_uid else next(iter(stores), None)
    if installation_uid and installation is None:
        raise HTTPException(404, "Magasin introuvable")
    try:
        permissions = set(json.loads(user.cash_permissions or "[]"))
        snapshot = json.loads(installation.cash_balances or "{}") if installation else {}
        result = report(snapshot.get("treasury", {}), permissions, user.email,
                        (user.role or "").lower() in FULL_VIEW_ROLES, date_from, date_to, sort)
        def total(query, model, column):
            if installation is None:
                return 0
            scoped = query.filter(model.installation_uid == installation.uid)
            return _period_query(scoped, model, date_from, date_to).with_entities(func.coalesce(func.sum(column), 0)).scalar()
        result["totals"]["sales"] = total(_visible(db, user, client), MirrorSale, MirrorSale.total) - total(_visible_returns(db, user, client), MirrorReturn, MirrorReturn.total)
        result["totals"]["expenses"] = total(_visible_expenses(db, user, client), MirrorExpense, MirrorExpense.amount)
    except (ValueError, TypeError) as error:
        raise HTTPException(422, str(error)) from error
    return {**result, "installation_uid": installation.uid if installation else "",
            "stores": [{"uid": row.uid, "label": row.shop_name or row.hostname or row.uid} for row in stores],
            "last_sync": snapshot.get("generated_at"), "available": "treasury" in snapshot}
