import json
from datetime import date, datetime, timezone
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import update
from sqlalchemy.orm import Session

from .. import licensing, remote_sales
from ..auth import get_current_user
from ..database import get_db
from ..models import BankAccount, BankWithdrawal, CashMovement, CashSession, CashTransfer, Employee, StaffAdvance, User
from ..permissions import has_permission
from .cash import lock_current_session

router = APIRouter(prefix="/api/treasury", tags=["treasury"])


class TreasuryInput(BaseModel):
    client_id: str = Field(min_length=1, max_length=64)
    amount: float = Field(gt=0, allow_inf_nan=False)
    date: datetime | None = None
    reason: str = Field(min_length=1, max_length=1000)

    @field_validator("date")
    @classmethod
    def utc_date(cls, value):
        return (value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)) if value else None

    @field_validator("reason")
    @classmethod
    def reason_required(cls, value):
        if not value.strip():
            raise ValueError("Le motif est obligatoire")
        return value.strip()


class WithdrawalInput(TreasuryInput):
    account_id: int = Field(gt=0)


class TransferInput(TreasuryInput):
    target_session_id: int = Field(gt=0)


class AdvanceInput(TreasuryInput):
    employee_id: int = Field(gt=0)
    bank_account_id: int | None = Field(default=None, gt=0)


def require(db, user, permission):
    if not has_permission(db, user, permission):
        raise HTTPException(403, "Droit insuffisant")


def _existing(db, model, payload, user):
    row = db.query(model).filter_by(client_id=payload.client_id).first()
    if row and (row.user_id != user.id or row.request_json != _request(payload)):
        raise HTTPException(409, "Identifiant déjà utilisé pour une autre opération")
    return row


def _request(payload):
    return json.dumps(payload.model_dump(mode="json"), sort_keys=True)


def _bank(db, account_id):
    account = db.get(BankAccount, account_id)
    if account is None or not account.is_active:
        raise HTTPException(404, "Compte bancaire introuvable")
    return account


def _current(db, user):
    session = lock_current_session(db, user)
    if session is None:
        raise HTTPException(400, "Ouvrez votre caisse avant cette opération")
    return session


def _movement(db, row, session_id, direction, kind):
    db.add(CashMovement(session_id=session_id, user_id=row.user_id, type=direction,
                        amount=row.amount, reason=row.reason, created_at=row.date,
                        client_id=f"{kind}:{row.id}:{direction}", kind=kind,
                        payment_method="Espèces", transfer_id=row.client_id if kind == "transfer" else None))


def new_withdrawal(db, payload, user):
    require(db, user, "versements_gerer")
    require(db, user, "tresorerie_consulter")
    previous = _existing(db, BankWithdrawal, payload, user)
    if previous:
        return previous
    _bank(db, payload.account_id)
    session = _current(db, user)
    row = BankWithdrawal(client_id=payload.client_id, account_id=payload.account_id,
                         cash_session_id=session.id, amount=payload.amount,
                         date=payload.date or datetime.now(timezone.utc), reason=payload.reason,
                         payment_method="Espèces", user_id=user.id, request_json=_request(payload))
    db.add(row)
    db.flush()
    _movement(db, row, session.id, "in", "withdrawal")
    db.flush()
    return row


def new_transfer(db, payload, user):
    require(db, user, "caisse_operations")
    previous = _existing(db, CashTransfer, payload, user)
    if previous:
        return previous
    source = db.query(CashSession).filter_by(opened_by_id=user.id, closed_at=None).first()
    if source is None:
        raise HTTPException(400, "Ouvrez votre caisse avant cette opération")
    if source.id == payload.target_session_id:
        raise HTTPException(400, "Les deux caisses doivent être différentes")
    ids = sorted([source.id, payload.target_session_id])
    for session_id in ids:
        db.execute(update(CashSession).where(CashSession.id == session_id, CashSession.closed_at.is_(None))
                   .values(opening_balance=CashSession.opening_balance))
    sessions = db.query(CashSession).filter(CashSession.id.in_(ids)).populate_existing().all()
    if len(sessions) != 2 or any(session.closed_at is not None for session in sessions):
        raise HTTPException(400, "Les deux caisses doivent être ouvertes")
    row = CashTransfer(client_id=payload.client_id, source_session_id=source.id,
                       target_session_id=payload.target_session_id, amount=payload.amount,
                       date=payload.date or datetime.now(timezone.utc), reason=payload.reason,
                       payment_method="Espèces", user_id=user.id, request_json=_request(payload))
    db.add(row)
    db.flush()
    _movement(db, row, source.id, "out", "transfer")
    _movement(db, row, row.target_session_id, "in", "transfer")
    db.flush()
    return row


def new_advance(db, payload, user):
    require(db, user, "paie_payer")
    previous = _existing(db, StaffAdvance, payload, user)
    if previous:
        return previous
    employee = db.get(Employee, payload.employee_id)
    if employee is None or not employee.is_active:
        raise HTTPException(404, "Travailleur introuvable")
    session = None
    if payload.bank_account_id:
        _bank(db, payload.bank_account_id)
    else:
        session = _current(db, user)
    row = StaffAdvance(client_id=payload.client_id, employee_id=employee.id,
                       bank_account_id=payload.bank_account_id, cash_session_id=session.id if session else None,
                       amount=payload.amount, date=payload.date or datetime.now(timezone.utc),
                       reason=payload.reason, payment_method="Banque" if payload.bank_account_id else "Espèces",
                       user_id=user.id, request_json=_request(payload))
    db.add(row)
    db.flush()
    if session:
        _movement(db, row, session.id, "out", "advance")
    db.flush()
    return row


def _save(db, row):
    db.commit()
    remote_sales.schedule()
    return {"id": row.id, "client_id": row.client_id, "amount": row.amount}


@router.post("/withdrawals", status_code=201, dependencies=[Depends(licensing.require_feature("versements"))])
def create_withdrawal(payload: WithdrawalInput, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    return _save(db, new_withdrawal(db, payload, user))


@router.post("/transfers", status_code=201, dependencies=[Depends(licensing.require_feature("versements"))])
def create_transfer(payload: TransferInput, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    return _save(db, new_transfer(db, payload, user))


@router.post("/advances", status_code=201, dependencies=[Depends(licensing.require_feature("paie"))])
def create_advance(payload: AdvanceInput, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    return _save(db, new_advance(db, payload, user))


@router.get("/options")
def options(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    from .bank import _account_balance
    permissions = [key for key in ("versements_gerer", "versements_valider", "tresorerie_consulter", "depenses_gerer", "caisse_operations", "recette_enregistrer", "paie_payer", "soldes_consulter", "clotures_consulter", "rapports_exporter") if has_permission(db, user, key)]
    if not permissions:
        raise HTTPException(403, "Droit insuffisant")
    return {
        "permissions": permissions,
        "banks": [{"id": row.id, "label": row.label or row.bank_name,
                   "balance": _account_balance(db, row.id) if "soldes_consulter" in permissions else None}
                  for row in db.query(BankAccount).filter_by(is_active=True).all()]
                 if any(key in permissions for key in ("versements_gerer", "depenses_gerer", "paie_payer")) else [],
        "sessions": [{"id": row.id, "label": row.opened_by.name if row.opened_by else str(row.id), "user_id": row.opened_by_id}
                     for row in db.query(CashSession).filter_by(closed_at=None).all()] if "caisse_operations" in permissions else [],
        "employees": [{"id": row.id, "label": row.full_name} for row in db.query(Employee).filter_by(is_active=True).all()] if "paie_payer" in permissions else [],
    }


@router.get("/history")
def history(date_from: date | None = None, date_to: date | None = None, sort: Literal["asc", "desc"] = "desc",
            db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    from ..treasury_snapshot import snapshot
    from ..treasury_report import report
    permissions = set(options(db, user)["permissions"])
    try:
        return report(snapshot(db), permissions, user.email, has_permission(db, user, "clotures_consulter"), date_from, date_to, sort,
                      funding_full_view=user.role != "vendeur")
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
