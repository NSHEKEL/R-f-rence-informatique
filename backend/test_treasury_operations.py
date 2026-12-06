import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app import migrate, mobile_ops
from app.database import Base
from app.models import AppMigration, BankAccount, BankDeposit, BankWithdrawal, CashMovement, CashSession, CashTransfer, CompanySettings, Employee, Expense, StaffAdvance, User
from app.routers import bank, cash, treasury
from app.schemas import BankDepositIn, CashMovementCreate
from app.treasury_report import report
from app.treasury_snapshot import snapshot


class TreasuryOperationsTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
        Base.metadata.create_all(self.engine)
        self.db = Session(self.engine, expire_on_commit=False)
        self.user = User(name="Admin", email="admin@test.invalid", hashed_password="unused", role="admin")
        self.other = User(name="Other", email="other@test.invalid", hashed_password="unused", role="vendeur")
        self.bank = BankAccount(bank_name="Test")
        self.employee = Employee(matricule="E1", last_name="Worker")
        self.db.add_all([self.user, self.other, self.bank, self.employee, CompanySettings(name="Test", mobile_money_to_cash=False)])
        self.db.flush()
        opened = datetime.now(timezone.utc) - timedelta(minutes=5)
        self.source = CashSession(opened_by_id=self.user.id, opening_balance=1000, opened_at=opened)
        self.target = CashSession(opened_by_id=self.other.id, opening_balance=50, opened_at=opened)
        self.db.add_all([self.source, self.target])
        self.db.commit()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def balance(self, session=None):
        self.db.flush()
        return cash.session_amounts(self.db, session or self.source).expected_cash

    def test_deposit_is_not_charge_withdrawal_and_bank_formula(self):
        deposit = bank.new_deposit(self.db, BankDepositIn(account_id=self.bank.id, amount=200), self.user)
        deposit.status = "validé"
        self.db.commit()
        self.assertEqual(self.balance(), 800)
        self.assertEqual(self.db.query(Expense).count(), 0)
        self.assertEqual(bank._account_balance(self.db, self.bank.id), 200)
        payload = treasury.WithdrawalInput(client_id="withdraw-1", account_id=self.bank.id, amount=60, reason="Appoint")
        row = treasury.new_withdrawal(self.db, payload, self.user)
        self.db.commit()
        self.assertEqual(treasury.new_withdrawal(self.db, payload, self.user).id, row.id)
        self.assertEqual(self.balance(), 860)
        self.db.add(Expense(label="Bank expense", amount=10, bank_account_id=self.bank.id, payment_method="Banque", created_by_id=self.user.id))
        advance = treasury.AdvanceInput(client_id="advance-bank", employee_id=self.employee.id, bank_account_id=self.bank.id, amount=20, reason="Avance")
        treasury.new_advance(self.db, advance, self.user)
        self.db.commit()
        self.assertEqual(bank._account_balance(self.db, self.bank.id), 110)
        self.assertEqual(self.balance(), 860)
        self.assertEqual(self.db.query(BankWithdrawal).count(), 1)
        self.assertEqual(self.db.query(Expense).count(), 1)

    def test_transfer_is_linked_atomic_idempotent_and_not_charge(self):
        payload = treasury.TransferInput(client_id="transfer-1", target_session_id=self.target.id, amount=100, reason="Fond de caisse")
        row = treasury.new_transfer(self.db, payload, self.user)
        self.db.commit()
        self.assertEqual((self.balance(), self.balance(self.target)), (900, 150))
        self.assertEqual(self.balance() + self.balance(self.target), 1050)
        self.assertEqual(self.db.query(CashMovement).filter_by(transfer_id=row.client_id).count(), 2)
        treasury.new_transfer(self.db, payload, self.user)
        self.db.commit()
        self.assertEqual(self.db.query(CashTransfer).count(), 1)
        self.assertEqual(self.db.query(Expense).count(), 0)
        for target in [self.source.id, 99999]:
            with self.assertRaises(HTTPException):
                treasury.new_transfer(self.db, treasury.TransferInput(client_id=f"bad-{target}", target_session_id=target, amount=100, reason="Test"), self.user)
            self.db.rollback()
        self.target.closed_at = datetime.now(timezone.utc)
        self.db.commit()
        with self.assertRaises(HTTPException):
            treasury.new_transfer(self.db, treasury.TransferInput(client_id="closed", target_session_id=self.target.id, amount=100, reason="Test"), self.user)
        self.db.rollback()
        self.assertEqual(self.db.query(CashMovement).count(), 2)
        self.assertEqual(self.balance(), 900)

    def test_advance_and_correction_reason_permissions_and_replay(self):
        advance = treasury.AdvanceInput(client_id="advance-cash", employee_id=self.employee.id, amount=80, reason="Avance")
        treasury.new_advance(self.db, advance, self.user)
        self.db.commit()
        self.assertEqual(self.balance(), 920)
        treasury.new_advance(self.db, advance, self.user)
        payload = CashMovementCreate(client_id="correction", type="in", kind="correction", amount=5, reason="Erreur de comptage")
        cash.new_movement(self.db, payload, self.user)
        self.db.commit()
        cash.new_movement(self.db, payload, self.user)
        self.db.commit()
        self.assertEqual(self.balance(), 925)
        self.assertEqual(self.db.query(Expense).count(), 0)
        self.assertEqual(self.db.query(StaffAdvance).count(), 1)
        self.assertEqual(snapshot(self.db)["advances"][0]["employee"], self.employee.full_name)
        with self.assertRaises(HTTPException):
            cash.new_movement(self.db, CashMovementCreate(type="out", kind="correction", amount=5, reason="   "), self.user)
        for handler, command in [(treasury.new_advance, advance), (cash.new_movement, payload),
                                 (treasury.new_withdrawal, treasury.WithdrawalInput(client_id="unauthorized", account_id=self.bank.id, amount=1, reason="Test")),
                                 (treasury.new_transfer, treasury.TransferInput(client_id="unauthorized", target_session_id=self.source.id, amount=1, reason="Test"))]:
            with self.assertRaises(HTTPException) as context:
                handler(self.db, command, self.other)
            self.assertEqual(context.exception.status_code, 403)
        with self.assertRaises(ValidationError):
            treasury.AdvanceInput(client_id="bad", employee_id=self.employee.id, amount=float("nan"), reason="Test")
        with self.assertRaises(ValidationError):
            treasury.WithdrawalInput(client_id="bad", account_id=self.bank.id, amount=1, reason="   ")

    def test_relay_replay_and_marker_failure_rolls_back_expense_and_deposit(self):
        state = SimpleNamespace(token="test-token", installation_uid="test-store", central_url="https://invalid.test")
        for index, (kind, payload, model) in enumerate([
            ("expense_create", {"label": "Expense", "amount": 10}, Expense),
            ("deposit_create", {"account_id": self.bank.id, "amount": 10}, BankDeposit),
            ("cash_movement_create", {"type": "in", "amount": 10, "reason": "Test"}, CashMovement),
            ("withdrawal_create", {"account_id": self.bank.id, "amount": 10, "reason": "Test"}, BankWithdrawal),
            ("transfer_create", {"target_session_id": self.target.id, "amount": 10, "reason": "Test"}, CashTransfer),
            ("advance_create", {"employee_id": self.employee.id, "amount": 10, "reason": "Test"}, StaffAdvance),
        ]):
            operation = {"id": index, "remote_id": f"remote-{index}", "kind": kind, "payload": payload, "created_by_email": self.user.email}
            with patch.object(mobile_ops.licensing, "state", return_value=state), patch.object(mobile_ops.licensing, "_get", return_value=[operation]), patch.object(mobile_ops.licensing, "_post"):
                with patch.object(self.db, "commit", side_effect=RuntimeError("marker commit failed")):
                    mobile_ops.process_pending(self.db)
                self.assertEqual(self.db.query(model).count(), 0)
                mobile_ops.process_pending(self.db)
                mobile_ops.process_pending(self.db)
                self.assertEqual(self.db.query(model).count(), 1)
            self.db.query(model).delete()
            self.db.commit()

    def test_period_report_scopes_balances_and_does_not_mutate_snapshot(self):
        self.assertIn("clotures_consulter", treasury.options(self.db, self.user)["permissions"])
        cash.new_movement(self.db, CashMovementCreate(type="in", amount=10, reason="Test"), self.user)
        self.db.commit()
        source = snapshot(self.db)
        permissions = {"caisse_operations", "soldes_consulter", "clotures_consulter", "tresorerie_consulter", "versements_gerer"}
        result = report(source, permissions, self.user.email, True)
        self.assertEqual(result["totals"]["cash_in"], 10)
        self.assertEqual(result["totals"]["expected_cash_sessions"], 1060)
        hidden = report(source, {"caisse_operations"}, self.user.email, False)
        self.assertIsNone(hidden["movements"][0]["amount"])
        self.assertEqual(source["movements"][0]["amount"], 10)
        self.assertEqual(report(source, permissions, self.other.email, False)["movements"], [])
        from datetime import date
        self.assertEqual(report(source, permissions, self.user.email, True, date(2000, 1, 1), date(2000, 1, 2))["movements"], [])

    def test_transfer_recipient_sees_own_till_movement_and_responsible_actor(self):
        treasury.new_transfer(self.db, treasury.TransferInput(client_id="recipient", target_session_id=self.target.id, amount=100, reason="Fonds"), self.user)
        self.db.commit()
        result = report(snapshot(self.db), {"caisse_operations", "soldes_consulter"}, self.other.email, False)
        self.assertEqual(len(result["movements"]), 1)
        self.assertEqual(result["movements"][0]["type"], "in")
        self.assertEqual(result["movements"][0]["amount"], 100)
        self.assertEqual(result["movements"][0]["seller_email"], self.user.email)

    def test_additive_schema_marker_retains_legacy_movement(self):
        legacy = create_engine("sqlite://")
        self.addCleanup(legacy.dispose)
        with legacy.begin() as connection:
            connection.execute(text("CREATE TABLE cash_movements (id INTEGER PRIMARY KEY, reason TEXT)"))
            connection.execute(text("INSERT INTO cash_movements (id, reason) VALUES (1, 'legacy')"))
        with patch.object(migrate, "engine", legacy):
            for name in ("kind", "payment_method", "transfer_id"):
                migrate._add_column("cash_movements", name, migrate.COLUMNS["cash_movements"][name])
        with legacy.begin() as connection:
            AppMigration.__table__.create(connection)
            migrate._treasury_mobile_schema(connection)
            migrate._treasury_mobile_schema(connection)
            self.assertEqual(connection.execute(text("SELECT reason, kind FROM cash_movements")).one(), ("legacy", "movement"))
            self.assertEqual(connection.execute(select(AppMigration.name)).all(), [("treasury_mobile_operations_v1",)])


if __name__ == "__main__":
    unittest.main()
