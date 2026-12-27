"""Apply the write operations the phone queued on the central server.

The phone never touches this database: it posts an operation on the central
relay, this module pulls it at each sync, applies it through the *same*
functions as the desktop routes (same business rules, same permission
checks), then reports the outcome. The shop database stays the single source
of truth.
"""

import urllib.parse

from fastapi import HTTPException
from sqlalchemy.orm import Session

from . import licensing
from .models import MobileOpApplied, User
from .permissions import has_permission
from .schemas import (
    BankDepositIn,
    ExpenseCreate,
    PayslipCreate,
    ReturnCreate,
)

# kind -> (route function, permission required). Same rights as the desktop.
KIND_PERMISSION = {
    "return_create": "retours",
    "expense_create": "depenses_gerer",
    "expense_delete": "depenses_gerer",
    "deposit_create": "versements_gerer",
    "payslip_create": "paie_gerer",
    "cash_movement_create": "caisse_operations",
    "withdrawal_create": "versements_gerer",
    "transfer_create": "caisse_operations",
    "advance_create": "paie_payer",
    "till_close": "caisse_fermer",
}


def _apply(db: Session, kind: str, payload: dict, user: User) -> str:
    """Run one operation; returns a detail message or raises HTTPException."""
    from .routers.accounting import _new_expense, delete_expense
    from .routers.bank import new_deposit
    from .routers.cash import new_movement
    from .routers.treasury import AdvanceInput, TransferInput, WithdrawalInput, new_advance, new_transfer, new_withdrawal
    from .schemas import CashMovementCreate
    from .routers.payroll import create_payslip
    from .routers.returns import create_return

    if kind == "return_create":
        result = create_return(ReturnCreate(**payload), db, user)
        return f"Avoir {result.reference} enregistré"
    if kind == "expense_create":
        result = _new_expense(db, ExpenseCreate(**payload), user)
        db.flush()
        return f"Dépense #{result.id} enregistrée. {getattr(result, 'funding_warning', '')}".strip()
    if kind == "expense_delete":
        delete_expense(int(payload.get("expense_id") or 0), db, user)
        return "Dépense supprimée"
    if kind == "deposit_create":
        result = new_deposit(db, BankDepositIn(**payload), user)
        return f"Versement #{result.id} enregistré"
    if kind == "payslip_create":
        result = create_payslip(PayslipCreate(**payload), db, user)
        return f"Bulletin {result.reference} enregistré"
    if kind == "cash_movement_create":
        result = new_movement(db, CashMovementCreate(**payload), user, "Mobile")
        return f"Mouvement #{result.id} enregistré. {getattr(result, 'funding_warning', '')}".strip()
    if kind == "till_close":
        from .auto_close import _pending
        from .models import CashSession
        from .routers.cash import _close_session, session_amounts
        from .schemas import CashSessionClose

        session = db.query(CashSession).filter(CashSession.id == int(payload.get("session_id") or 0)).first()
        if session is None:
            raise HTTPException(404, "Caisse introuvable")
        seller = db.query(User).filter(User.id == session.opened_by_id).first()
        if session.closed_at is not None:
            return "Caisse déjà fermée"
        if _pending(db, session):
            raise HTTPException(409, "Ventes hors-ligne en attente de revue : fermeture refusée par sécurité")
        totals = session_amounts(db, session)
        note = "Fermeture à distance (téléphone) – non comptée"
        _close_session(db, session, CashSessionClose(closing_balance=totals.expected_cash, note=note), user,
                       totals=totals)
        return f"Caisse de {seller.name if seller else session.opened_by_id} fermée à distance, non comptée"
    handlers = {"withdrawal_create": (WithdrawalInput, new_withdrawal),
                "transfer_create": (TransferInput, new_transfer), "advance_create": (AdvanceInput, new_advance)}
    if kind in handlers:
        schema, handler = handlers[kind]
        result = handler(db, schema(**payload), user)
        return f"Opération #{result.id} enregistrée"
    raise HTTPException(status_code=400, detail="Opération inconnue")


def process_pending(db: Session) -> int:
    """Pull the phone's queued operations, apply them, report back.

    Returns the number of operations processed (applied or rejected).
    """
    row = licensing.state(db)
    if row is None or not row.token:
        return 0
    base = (row.central_url or licensing.central_url()).rstrip("/")
    if not base:
        return 0
    query = urllib.parse.urlencode(
        {"installation_uid": row.installation_uid, "token": row.token}
    )
    try:
        ops = licensing._get(  # noqa: SLF001 - same module family
            f"{base}/api/central/public/mobile-ops?{query}"
        )
    except Exception:
        return 0
    if not isinstance(ops, list) or not ops:
        return 0

    results = []
    for op in ops:
        remote_id = op.get("remote_id") or ""
        status, detail = "applied", ""
        already = (
            db.query(MobileOpApplied)
            .filter(MobileOpApplied.remote_id == remote_id)
            .first()
            if remote_id
            else None
        )
        if already is not None:
            status, detail = "applied", "Déjà appliquée (anti-doublon)"
        else:
            kind = op.get("kind") or ""
            user = (
                db.query(User)
                .filter(User.email == (op.get("created_by_email") or ""))
                .first()
            )
            try:
                if kind not in KIND_PERMISSION:
                    raise HTTPException(400, "Opération inconnue")
                if user is None or not user.is_active:
                    raise HTTPException(403, "Utilisateur introuvable ou inactif")
                permitted = has_permission(db, user, KIND_PERMISSION[kind])
                if kind == "cash_movement_create" and (op.get("payload") or {}).get("type") == "in":
                    permitted = permitted or has_permission(db, user, "recette_enregistrer")
                if not permitted:
                    raise HTTPException(403, "Droit insuffisant")
                if kind in {"deposit_create", "expense_create", "expense_delete"} and not has_permission(db, user, "tresorerie_consulter"):
                    raise HTTPException(403, "Droit insuffisant : trésorerie")
                payload = dict(op.get("payload") or {})
                if kind in {"cash_movement_create", "withdrawal_create", "transfer_create", "advance_create"}:
                    payload["client_id"] = remote_id
                detail = _apply(db, kind, payload, user)
                if remote_id:
                    db.add(MobileOpApplied(remote_id=remote_id))
                db.commit()
            except HTTPException as exc:
                db.rollback()
                status, detail = "rejected", str(exc.detail)
            except Exception as exc:  # noqa: BLE001
                db.rollback()
                status, detail = "rejected", str(exc)[:500]
        results.append({"id": op.get("id"), "status": status, "detail": detail})

    if results:
        try:
            licensing._post(  # noqa: SLF001 - same module family
                f"{base}/api/central/public/mobile-ops/ack",
                {
                    "installation_uid": row.installation_uid,
                    "token": row.token,
                    "results": results,
                },
            )
        except Exception:
            pass  # kept pending centrally; the next pull just skips them
    return len(results)
