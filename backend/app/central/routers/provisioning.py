"""API used by an installed EasyGest: register once, then synchronise.

These are the only routes a shop can reach: they never expose another
client's data, and everything they answer is signed by the server.
"""

import json
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.orm import Session

from ..database import get_db
from ..operation_locks import lock_operations
from .. import events, mailer
from ..database import SessionLocal
from ..models import (
    Client,
    GlobalAdmin,
    Installation,
    License,
    MirrorReturn,
    MirrorExpense,
    MirrorSale,
    MirrorExclusion,
    MirrorSupportRequest,
    PendingTransfer,
    MirrorUser,
    MobileOperation,
    Plan,
    STATUS_ACTIVE,
)
from ..schemas import (
    LicenseAnswer,
    MirrorRequest,
    PublicPlan,
    RegisterRequest,
    SyncRequest,
    TransferPendingOut,
    TransferPushIn,
    TransferReceivedIn,
)
from ..security import license_public_key
from ..service import (
    create_license,
    current_license,
    license_answer,
    log,
    new_installation_token,
    plan_feature_codes,
    utcnow,
)

from .mobile import mobile_code
from .. import offline_sales

router = APIRouter(prefix="/api/central/public", tags=["central-public"])


@router.post("/offline/delegate")
def delegate_offline(payload: offline_sales.DelegateRequest, db: Session = Depends(get_db)):
    return offline_sales.delegate(db, payload)


@router.post("/offline/events")
def offline_events(payload: offline_sales.UploadRequest, db: Session = Depends(get_db)):
    return offline_sales.upload(db, payload)


def _naive(value: datetime | None) -> datetime | None:
    """Store dates without a zone: PostgreSQL columns here are naive."""
    if value is None:
        return None
    return value.replace(tzinfo=None) if value.tzinfo else value


@router.get("/key")
def public_key():
    """Key an installation pins to check the signature of its licence."""
    return {"public_key": license_public_key()}


@router.get("/plans", response_model=list[PublicPlan])
def offered_plans(db: Session = Depends(get_db)):
    """Formulas shown on "Choisissez votre formule"."""
    plans = (
        db.query(Plan)
        .filter(Plan.is_active.is_(True), Plan.is_public.is_(True))
        .order_by(Plan.position, Plan.id)
        .all()
    )
    return [
        PublicPlan(
            code=plan.code,
            name=plan.name,
            description=plan.description or "",
            price=plan.price or 0,
            currency=plan.currency or "FCFA",
            duration_days=plan.duration_days or 0,
            features=plan_feature_codes(db, plan),
        )
        for plan in plans
    ]


@router.post("/register", response_model=LicenseAnswer, status_code=201)
def register(
    payload: RegisterRequest, request: Request, db: Session = Depends(get_db)
):
    """First configuration of a workstation: create the client and licence."""
    uid = payload.installation_uid.strip()
    if len(uid) < 16:
        raise HTTPException(status_code=400, detail="Identifiant d'installation invalide")
    # No formula chosen: a first activation starts the free 30-day trial.
    plan = (
        db.query(Plan)
        .filter(
            Plan.code == (payload.plan_code or "essai"),
            Plan.is_active.is_(True),
        )
        .first()
    )
    if plan is None:
        raise HTTPException(status_code=404, detail="Formule introuvable")

    installation = (
        db.query(Installation).filter(Installation.uid == uid).first()
    )
    if installation is not None:
        # Re-installation on the same computer: keep the client and licence.
        license_ = current_license(db, installation.client)
        if license_ is None:
            license_ = create_license(db, installation.client, plan)
            installation.license_id = license_.id
        installation.token = new_installation_token()
        installation.version = payload.version
        installation.hostname = payload.hostname
        if payload.installation_name.strip():
            installation.shop_name = payload.installation_name.strip()
        installation.last_seen = utcnow()
        db.commit()
        return LicenseAnswer(
            license=license_answer(db, installation, license_),
            public_key=license_public_key(),
            token=installation.token,
        )

    company = payload.company.strip() or "Client EasyGest"
    client = Client(
        company=company,
        manager=payload.manager,
        phone=payload.phone,
        email=payload.email,
        address=payload.address,
        city=payload.city,
        rccm=payload.rccm,
        sector=payload.sector,
    )
    db.add(client)
    db.commit()
    db.refresh(client)
    license_ = create_license(db, client, plan)
    installation = Installation(
        client_id=client.id,
        license_id=license_.id,
        uid=uid,
        token=new_installation_token(),
        hostname=payload.hostname,
        shop_name=payload.installation_name.strip(),
        version=payload.version,
        users_count=payload.users_count,
        last_seen=utcnow(),
        last_sync=utcnow(),
        last_ip=request.client.host if request.client else "",
    )
    db.add(installation)
    db.commit()
    db.refresh(installation)
    log(
        db,
        None,
        client,
        "Enregistrement installation",
        "",
        f"{plan.name} · {uid}",
    )
    return LicenseAnswer(
        license=license_answer(db, installation, license_),
        public_key=license_public_key(),
        token=installation.token,
    )


_updates_cache: dict = {"at": 0.0, "payload": None}


@router.get("/updates/latest")
def updates_latest():
    """Relay of the GitHub latest-release metadata.

    Some shop networks cannot reach GitHub at all, while the central server
    stays reachable — the synchronization proves it. The installer download
    itself keeps its direct address: only the small version check is relayed.
    Answers are cached ten minutes to spare the GitHub quota.
    """
    import time as _time
    import urllib.error
    import urllib.request

    if _updates_cache["payload"] is not None and _time.time() - _updates_cache["at"] < 600:
        return _updates_cache["payload"]
    headers = {"User-Agent": "EasyGest-central", "Accept": "application/vnd.github+json"}
    # The tag comes from the release page redirect, which has no quota; the
    # API only provides the notes, best effort (60 requests/hour per address).
    page = urllib.request.Request(
        "https://github.com/NSHEKEL/R-f-rence-informatique/releases/latest",
        headers=headers, method="HEAD",
    )
    try:
        with urllib.request.urlopen(page, timeout=20) as response:
            final = response.geturl()
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise HTTPException(status_code=502, detail=f"GitHub injoignable : {exc}") from exc
    marker = "/releases/tag/"
    if marker not in final:
        raise HTTPException(status_code=502, detail="Aucune version publiée")
    tag = final.split(marker, 1)[1].split("?", 1)[0].split("/", 1)[0]
    notes = ""
    published_at = ""
    api = urllib.request.Request(
        "https://api.github.com/repos/NSHEKEL/R-f-rence-informatique/releases/latest",
        headers=headers,
    )
    try:
        with urllib.request.urlopen(api, timeout=15) as response:
            release = json.loads(response.read().decode("utf-8"))
        if str(release.get("tag_name", "")) == tag:
            notes = str(release.get("body", "") or "")
            published_at = str(release.get("published_at", "") or "")
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        pass
    payload = {"version": tag, "notes": notes, "published_at": published_at}
    _updates_cache["at"] = _time.time()
    _updates_cache["payload"] = payload
    return payload


@router.post("/mirror")
def mirror(payload: MirrorRequest, db: Session = Depends(get_db)):
    """Read-only copy pushed by a shop for consultation from a phone."""
    installation = (
        db.query(Installation)
        .filter(Installation.uid == payload.installation_uid.strip())
        .with_for_update()
        .first()
    )
    if installation is None:
        # Same healing as /sync: a shop that only ever reaches the mirror
        # (the « Activer / actualiser » button of the settings) recreates its
        # lost installation here instead of hitting a dead end.
        installation = _recreate_installation(
            db,
            payload.installation_uid,
            payload.token,
        )
        if installation is None:
            raise HTTPException(status_code=404, detail="Installation inconnue")
    if not payload.token or payload.token != installation.token:
        raise HTTPException(status_code=401, detail="Installation non autorisée")
    client = installation.client

    lock_operations(db, client.id, installation.uid,
                    [sale.operation_id for sale in payload.sales] + [str(exclusion.operation_id) for exclusion in payload.offline_exclusions])
    known = {
        row.email: row
        for row in db.query(MirrorUser).filter(MirrorUser.client_id == client.id)
    }
    for user in payload.users:
        email = user.email.strip().lower()
        if not email:
            continue
        row = known.pop(email, None)
        if row is None:
            row = MirrorUser(client_id=client.id, email=email)
            db.add(row)
        row.name = user.name
        row.role = user.role
        row.hashed_password = user.hashed_password
        row.is_active = user.is_active
        row.cash_permissions = json.dumps(user.cash_permissions)
    for row in known.values():
        # An account removed at the counter loses its phone access, but its
        # sales stay readable by the shop.
        row.is_active = False

    # A copy with no sale at all while the shop already sells means the
    # central database was rebuilt (or never fed): the shop must replay its
    # history instead of only the rows after its cursor.
    mirror_was_empty = not db.query(MirrorSale.id).filter(MirrorSale.client_id == client.id).first()
    if payload.resync_done and installation.resync_requested:
        installation.resync_requested = False
    resync = not payload.resync_done and (
        (mirror_was_empty and len(payload.sales) > 0) or bool(installation.resync_requested)
    )
    stored = {
        row.reference: row
        for row in db.query(MirrorSale).filter(MirrorSale.client_id == client.id)
    }
    by_operation = {(row.installation_uid, row.operation_id): row for row in stored.values() if row.operation_id}
    exclusions = {row.operation_id: row for row in db.query(MirrorExclusion).filter_by(client_id=client.id, installation_uid=installation.uid)}
    excluded_operations = []
    for exclusion in payload.offline_exclusions:
        operation_id = str(exclusion.operation_id)
        record = exclusions.get(operation_id)
        if record is None:
            record = MirrorExclusion(client_id=client.id, installation_uid=installation.uid, operation_id=operation_id, payload=exclusion.model_dump_json())
            db.add(record)
            exclusions[operation_id] = record
        row = by_operation.get((installation.uid, operation_id))
        if row is not None:
            if not row.excluded:
                row.exclusion = record.payload
            row.excluded = True
        excluded_operations.append(operation_id)
    new_sales = []
    collisions = []
    for sale in payload.sales:
        row = by_operation.get((installation.uid, sale.operation_id)) if sale.operation_id else None
        row = row or stored.get(sale.reference)
        if row and row.operation_id and sale.operation_id and (row.operation_id != sale.operation_id or row.installation_uid != installation.uid):
            # Two different operations share one reference (offline sales on
            # several posts, renumbered after a restore): the original copy
            # stays, the newcomer is skipped — but one bad apple must never
            # reject the whole batch, which is what blocked every copy.
            collisions.append(sale.reference)
            continue
        if row is None:
            row = MirrorSale(client_id=client.id, reference=sale.reference)
            db.add(row)
            if sale.operation_id not in exclusions:
                new_sales.append(sale)
        row.installation_uid = installation.uid
        row.operation_id = sale.operation_id or row.operation_id
        exclusion = exclusions.get(row.operation_id)
        if exclusion is not None:
            row.excluded = True
            row.exclusion = exclusion.payload
        row.provisional = False
        row.reference = sale.reference
        row.date = _naive(sale.date)
        row.total = sale.total
        row.returned_total = sale.returned_total or 0
        row.status = sale.status
        row.payment_method = sale.payment_method
        row.customer = sale.customer
        row.seller = sale.seller
        row.seller_email = sale.seller_email.strip().lower()
        row.items = json.dumps(sale.items, ensure_ascii=False)
        stored[sale.reference] = row
        if row.operation_id:
            by_operation[(installation.uid, row.operation_id)] = row

    credits = {
        row.reference: row
        for row in db.query(MirrorReturn).filter(MirrorReturn.client_id == client.id)
    }
    for credit in payload.returns:
        row = credits.get(credit.reference)
        if row is None:
            row = MirrorReturn(client_id=client.id, reference=credit.reference)
            db.add(row)
        row.installation_uid = installation.uid
        row.sale_reference = credit.sale_reference
        row.date = _naive(credit.date)
        row.total = credit.total
        row.reason = credit.reason
        row.customer = credit.customer
        row.seller = credit.seller
        row.seller_email = credit.seller_email.strip().lower()
        row.items = json.dumps(credit.items, ensure_ascii=False)

    expenses = {
        row.remote_id: row
        for row in db.query(MirrorExpense).filter(
            MirrorExpense.client_id == client.id
        )
    }
    for expense in payload.expenses:
        row = expenses.get(expense.remote_id)
        if row is None:
            row = MirrorExpense(client_id=client.id, remote_id=expense.remote_id)
            db.add(row)
        row.installation_uid = installation.uid
        row.date = _naive(expense.date)
        row.label = expense.label
        row.category = expense.category
        row.amount = expense.amount
        row.seller = expense.seller
        row.seller_email = expense.seller_email.strip().lower()

    deletions_acked: list[int] = []
    if payload.expense_deletions:
        for remote_id in payload.expense_deletions[:500]:
            row = expenses.get(remote_id)
            if row is not None and row.installation_uid == installation.uid:
                db.delete(row)
            # Acknowledged whether present or already gone: the tombstone has
            # done its job either way.
            deletions_acked.append(remote_id)

    # Magasin identity self-declared by the shop (never overwrites a name or
    # city the console set by hand).
    if payload.shop_name and not installation.shop_name:
        installation.shop_name = payload.shop_name.strip()[:200]
    if payload.city and not installation.city:
        installation.city = payload.city.strip()[:200]
    if payload.address and not installation.address:
        installation.address = payload.address.strip()[:300]

    known_requests = {
        row.local_id: row
        for row in db.query(MirrorSupportRequest).filter(
            MirrorSupportRequest.client_id == client.id,
            MirrorSupportRequest.installation_uid == installation.uid,
        )
    }
    new_requests = []
    for req in payload.support_requests:
        if req.local_id in known_requests:
            continue  # never duplicate a demand already received
        db.add(
            MirrorSupportRequest(
                client_id=client.id,
                installation_uid=installation.uid,
                local_id=req.local_id,
                name=req.name[:200],
                email=req.email[:200],
                subject=req.subject[:300],
                category=(req.category or "assistance")[:50],
                message=req.message[:10000],
                created_at=_naive(req.created_at) or utcnow(),
            )
        )
        new_requests.append(req)

    installation.last_seen = utcnow()
    if payload.cash_balances is not None:
        installation.cash_balances = payload.cash_balances.model_dump_json()
    db.commit()

    # Real-time fan-out: consoles watching right now are told within a second.
    for sale in new_sales:
        events.publish(
            "vente",
            {
                "client_id": client.id,
                "client_name": client.company,
                "installation_uid": installation.uid,
                "shop_name": installation.shop_name or installation.hostname,
                "city": installation.city,
                "reference": sale.reference,
                "total": sale.total,
                "seller": sale.seller,
                "date": sale.date.isoformat() if sale.date else None,
            },
        )
    for req in new_requests:
        events.publish(
            "support",
            {
                "client_id": client.id,
                "client_name": client.company,
                "installation_uid": installation.uid,
                "subject": req.subject,
                "category": req.category,
            },
        )
    _alert_support_requests(db, client, installation, new_requests)
    return {"status": "ok", "code": mobile_code(db, client), "sales": len(payload.sales), "excluded_operations": excluded_operations, "collisions": collisions,
            "resync": resync, "expense_deletions_acked": deletions_acked}


def _alert_support_requests(db, client, installation, requests) -> None:
    """E-mail the global admin for each new demand; failures are recorded on
    the row itself (email_sent stays False) so nothing is ever pretended."""
    import os
    import threading

    if not requests:
        return
    recipient = os.getenv("CENTRAL_ALERT_EMAIL", "").strip()
    if not recipient:
        admin = db.query(GlobalAdmin).filter(GlobalAdmin.is_active.is_(True)).first()
        recipient = admin.email if admin else ""
    if not recipient:
        return

    def _work():
        session = SessionLocal()
        try:
            for req in requests:
                row = (
                    session.query(MirrorSupportRequest)
                    .filter(
                        MirrorSupportRequest.client_id == client.id,
                        MirrorSupportRequest.installation_uid == installation.uid,
                        MirrorSupportRequest.local_id == req.local_id,
                    )
                    .first()
                )
                if row is None:
                    continue
                row.email_attempts = (row.email_attempts or 0) + 1
                try:
                    mailer.send_alert(
                        recipient,
                        f"[EasyGest] Demande {req.category} — {req.subject}",
                        "Nouvelle demande reçue depuis la console EasyGest.\n\n"
                        f"Client : {client.company}\n"
                        f"Magasin : {installation.shop_name or installation.hostname}"
                        f" ({installation.city or '—'})\n"
                        f"Catégorie : {req.category}\n"
                        f"Sujet : {req.subject}\n"
                        f"De : {req.name} <{req.email}>\n\n"
                        "Le contenu complet est consultable dans la console,"
                        " section « Suggestions et critiques ».",
                    )
                    row.email_sent = True
                    row.email_error = ""
                except Exception as exc:  # noqa: BLE001 - recorded, never hidden
                    row.email_sent = False
                    row.email_error = str(exc)[:500]
                session.commit()
        finally:
            session.close()

    threading.Thread(target=_work, daemon=True).start()


def _recreate_installation(
    db: Session,
    uid: str,
    token: str,
    plan_code: str = "",
    version: str = "",
    users_count: int = 0,
    ip: str = "",
    company: str = "",
) -> Installation | None:
    """Re-create a lost installation on the spot, same uid and token.

    The central database was rebuilt (migration, fresh hosting): rather than
    cutting the shop off, its next contact recreates the installation — the
    same thing anyone can already do openly through /register — and flags it
    so its history replays. The console can then move the client back to its
    real formula if the fallback trial is not the right one. Returns None when
    the identity presented is not even plausible.
    """
    if len(uid.strip()) < 16 or not token:
        return None
    plan = (
        db.query(Plan).filter(Plan.code == plan_code, Plan.is_active.is_(True)).first()
        or db.query(Plan).filter(Plan.code == "essai", Plan.is_active.is_(True)).first()
    )
    if plan is None:
        return None
    client = Client(company=company.strip() or "Client EasyGest")
    db.add(client)
    db.commit()
    db.refresh(client)
    license_ = create_license(db, client, plan)
    installation = Installation(
        client_id=client.id,
        license_id=license_.id,
        uid=uid.strip(),
        token=token,
        version=version,
        users_count=users_count,
        last_seen=utcnow(),
        last_sync=utcnow(),
        last_ip=ip,
        resync_requested=True,
        plan_recovery_pending=True,
    )
    db.add(installation)
    db.commit()
    db.refresh(installation)
    log(db, None, client, "Installation recréée après perte", "", f"{plan.name} · {installation.uid}")
    return installation


@router.post("/sync", response_model=LicenseAnswer)
def sync(payload: SyncRequest, request: Request, db: Session = Depends(get_db)):
    """Periodic check-in: the server decides what the installation may do."""
    installation = (
        db.query(Installation)
        .filter(Installation.uid == payload.installation_uid.strip())
        .first()
    )
    if installation is None:
        installation = _recreate_installation(
            db,
            payload.installation_uid,
            payload.token,
            plan_code=payload.plan_code,
            version=payload.version,
            users_count=payload.users_count,
            ip=request.client.host if request.client else "",
            company=payload.company,
        )
        if installation is None:
            raise HTTPException(status_code=404, detail="Installation inconnue")
        license_ = (
            db.query(License).filter(License.id == installation.license_id).first()
        )
        return LicenseAnswer(license=license_answer(db, installation, license_))
    # Constant work either way: an installation only proves itself with the
    # token handed out at registration.
    if not payload.token or payload.token != installation.token:
        raise HTTPException(status_code=401, detail="Installation non autorisée")

    installation.last_seen = utcnow()
    installation.last_sync = utcnow()
    installation.last_ip = request.client.host if request.client else ""
    if payload.version:
        installation.version = payload.version
    if payload.users_count:
        installation.users_count = payload.users_count
    client = installation.client
    # « EasyGest » is the untouched default of the shop settings: it carries
    # no information, so it neither writes nor protects a name.
    generic = {"", "Client EasyGest", "EasyGest"}
    if (
        payload.company.strip() not in generic
        and client.company.strip() in generic
    ):
        client.company = payload.company.strip()
    db.commit()

    license_ = (
        db.query(License).filter(License.id == installation.license_id).first()
        or current_license(db, installation.client)
    )
    if license_ is None:
        raise HTTPException(status_code=404, detail="Aucune licence")
    # An installation recovered after the central loss starts on the fallback
    # trial because neither the mirror nor the re-created row knows the real
    # formula. The shop does, and says it at every check-in: apply it once,
    # whenever the first sync after the recovery arrives — the history replay
    # usually ends long before that, so resync_requested cannot be the signal.
    # Never when the console has acted on the licence in between (suspended,
    # revoked, or already moved to the right formula): the vendor stays in
    # control.
    if installation.plan_recovery_pending and license_.status == STATUS_ACTIVE:
        if not payload.plan_code:
            installation.plan_recovery_pending = False
            db.commit()
        else:
            plan = (
                db.query(Plan)
                .filter(Plan.code == payload.plan_code, Plan.is_active.is_(True))
                .first()
            )
            if plan is not None:
                installation.plan_recovery_pending = False
                if plan.id != license_.plan_id:
                    license_ = create_license(db, installation.client, plan)
                    installation.license_id = license_.id
                db.commit()
    return LicenseAnswer(license=license_answer(db, installation, license_))


def _installation(db: Session, uid: str, token: str) -> Installation:
    """Same authentication as the mirror: uid + installation token."""
    installation = (
        db.query(Installation)
        .filter(Installation.uid == (uid or "").strip())
        .first()
    )
    if installation is None or not token or token != installation.token:
        raise HTTPException(status_code=401, detail="Installation non autorisée")
    return installation


@router.post("/transfers", status_code=201)
def push_transfer(payload: TransferPushIn, db: Session = Depends(get_db)):
    """An emitting shop relays a shipment for the destination shop."""
    installation = _installation(db, payload.installation_uid, payload.token)
    if not payload.to_shop.strip() or not payload.items:
        raise HTTPException(status_code=400, detail="Magasin ou lignes manquants")
    row = PendingTransfer(
        installation_uid=installation.uid,
        from_shop=(installation.shop_name or "").strip(),
        to_shop=payload.to_shop.strip().lower(),
        reference=payload.reference.strip(),
        note=payload.note.strip(),
        items=json.dumps(
            [item.model_dump() for item in payload.items], ensure_ascii=False
        ),
    )
    db.add(row)
    db.commit()
    return {"id": row.id}


@router.get("/transfers", response_model=list[TransferPendingOut])
def pending_transfers(
    installation_uid: str,
    token: str,
    shop: str,
    db: Session = Depends(get_db),
):
    """Shipments awaiting the shop `shop` (name as declared in its settings)."""
    _installation(db, installation_uid, token)
    wanted = (shop or "").strip().lower()
    if not wanted:
        return []
    return (
        db.query(PendingTransfer)
        .filter(
            PendingTransfer.status == "pending",
            PendingTransfer.to_shop == wanted,
        )
        .order_by(PendingTransfer.created_at.desc())
        .all()
    )


@router.post("/transfers/{transfer_id}/received")
def transfer_received(
    transfer_id: int, payload: TransferReceivedIn, db: Session = Depends(get_db)
):
    """Destination shop confirms the goods are in: the relay closes."""
    _installation(db, payload.installation_uid, payload.token)
    row = db.query(PendingTransfer).get(transfer_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Transfert introuvable")
    row.status = "received"
    row.received_at = utcnow()
    db.commit()
    return {"received": True}


# ---------- Mobile write operations (phone -> relay -> shop DB) ----------


@router.get("/mobile-ops")
def pending_mobile_ops(
    installation_uid: str,
    token: str,
    db: Session = Depends(get_db),
):
    """Operations the phone queued, waiting for the shop to apply them."""
    installation = _installation(db, installation_uid, token)
    rows = (
        db.query(MobileOperation)
        .filter(
            MobileOperation.installation_uid == installation.uid,
            MobileOperation.status == "pending",
        )
        .order_by(MobileOperation.created_at.asc())
        .limit(100)
        .all()
    )
    return [
        {
            "id": row.id,
            "remote_id": row.remote_id,
            "kind": row.kind,
            "payload": json.loads(row.payload or "{}"),
            "created_by_email": row.created_by_email,
            "created_at": row.created_at.isoformat() if row.created_at else None,
        }
        for row in rows
    ]


@router.post("/mobile-ops/ack")
def ack_mobile_ops(payload: dict, db: Session = Depends(get_db)):
    """The shop reports the outcome of each operation it processed."""
    _installation(db, payload.get("installation_uid", ""), payload.get("token", ""))
    updated = 0
    for result in payload.get("results") or []:
        row = db.query(MobileOperation).get(result.get("id"))
        if row is None:
            continue
        status = result.get("status")
        if status not in MobileOperation.STATUSES[1:]:
            continue
        row.status = status
        row.detail = (result.get("detail") or "")[:2000]
        row.applied_at = utcnow()
        updated += 1
    db.commit()
    return {"updated": updated}
