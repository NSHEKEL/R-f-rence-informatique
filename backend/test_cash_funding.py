import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from fastapi import HTTPException
from sqlalchemy import create_engine, inspect, text

import test_treasury_operations as fixtures
from app import migrate, mobile_ops
from app.models import CashMovement, CashSession, Expense, RolePermission, Sale
from app.routers import accounting, cash, treasury
from app.schemas import CashMovementCreate, ExpenseCreate
from app.treasury_report import report
from app.treasury_snapshot import snapshot


class CashFundingTests(unittest.TestCase):
    setUp = fixtures.TreasuryOperationsTests.setUp
    tearDown = fixtures.TreasuryOperationsTests.tearDown
    balance = fixtures.TreasuryOperationsTests.balance

    def expense(self, amount=100, user=None, **kwargs):
        row = accounting._new_expense(self.db, ExpenseCreate(label="Charge", amount=amount, payment_method="Espèces", **kwargs), user or self.user)
        self.db.commit()
        return row

    def movement(self, amount=100, user=None, **kwargs):
        row = cash.new_movement(self.db, CashMovementCreate(type="out", amount=amount, reason="Charge", **kwargs), user or self.user)
        self.db.commit()
        return row

    def test_richest_is_expected_cash_not_opening_and_counts_once(self):
        self.db.add(Sale(reference="PAID", cash_session_id=self.target.id, total=2000, paid_amount=2000,
                         status="Payée", payment_method="Espèces"))
        self.db.commit()
        row = self.expense(100)
        self.assertEqual(row.cash_session_id, self.target.id)
        self.assertEqual((self.balance(), self.balance(self.target)), (1000, 1950))
        totals = cash._global_totals(self.db, [self.source, self.target], self.user)
        self.assertEqual((totals["cash_expenses"], totals["expected_cash"]), (100, 2950))

    def test_automatic_rechecks_current_balances_for_consecutive_operations(self):
        self.assertEqual(cash.funding_options(self.db, self.user)["recommended_funding_id"], self.source.id)
        self.assertEqual(self.movement(980).session_id, self.source.id)
        self.assertEqual(cash.funding_options(self.db, self.user)["recommended_funding_id"], self.target.id)
        self.assertEqual(self.movement(10).session_id, self.target.id)

    def test_insufficient_everywhere_uses_richest_without_blocking(self):
        row = self.expense(2000)
        self.assertEqual(row.cash_session_id, self.source.id)
        self.assertTrue(row.funding_warning)
        self.assertEqual(self.balance(), -1000)
        row = self.movement(2000)
        self.assertEqual(row.session_id, self.target.id)
        self.assertTrue(row.funding_warning)
        self.assertEqual(self.balance(self.target), -1950)

    def test_manual_choice_and_movement_idempotency(self):
        self.assertEqual(self.expense(10, cash_session_id=self.target.id).cash_session_id, self.target.id)
        row = self.movement(100, cash_session_id=self.target.id, client_id="explicit")
        self.assertTrue(row.funding_warning)
        self.assertEqual(self.movement(100, cash_session_id=self.target.id, client_id="explicit").id, row.id)
        self.assertEqual(self.db.query(CashMovement).count(), 1)
        with self.assertRaises(HTTPException) as refused:
            self.movement(100, cash_session_id=self.source.id, client_id="explicit")
        self.assertEqual(refused.exception.status_code, 409)

    def test_seller_still_uses_own_till_and_cannot_override_other(self):
        self.db.add(RolePermission(role="vendeur", permission="caisse_operations", allowed=True))
        self.db.commit()
        self.assertEqual(self.expense(20, user=self.other).cash_session_id, self.target.id)
        self.assertEqual(self.movement(20, user=self.other).session_id, self.target.id)
        with self.assertRaises(HTTPException) as refused:
            self.expense(10, user=self.other, cash_session_id=self.source.id)
        self.assertEqual(refused.exception.status_code, 403)
        self.db.rollback()
        self.assertIsNone(cash.funding_options(self.db, self.other)["recommended_funding_id"])

    def test_admin_without_till_is_counted_globally_once(self):
        self.db.delete(self.source)
        self.target.opening_balance = 1000
        self.db.commit()
        expense = self.expense(100)
        movement = self.movement(50)
        self.assertEqual((expense.cash_session_id, movement.session_id), (self.target.id, self.target.id))
        totals = cash._global_totals(self.db, [self.target], self.user)
        self.assertEqual((totals["cash_expenses"], totals["exits_total"], totals["expected_cash"]), (100, 50, 850))

    def test_manager_without_own_till_and_without_balance_permission(self):
        self.user.role = "gestionnaire"
        self.db.delete(self.source)
        self.db.add(RolePermission(role="gestionnaire", permission="caisse_operations", allowed=True))
        self.db.commit()
        row = self.movement(100)
        self.assertEqual(row.session_id, self.target.id)
        options = cash.funding_options(self.db, self.user)
        self.assertIsNone(options["recommended_funding_id"])
        self.assertIsNone(options["funding_sessions"][0]["expected_cash"])
        data = treasury.history(db=self.db, user=self.user)
        self.assertIsNone(data["recommended_funding_id"])

    def test_no_balance_permission_hides_ranking_in_live_and_snapshot_options(self):
        self.user.role = "gestionnaire"
        self.db.add(RolePermission(role="gestionnaire", permission="caisse_operations", allowed=True))
        self.target.opening_balance = 5000
        self.db.commit()
        for options in [cash.funding_options(self.db, self.user),
                        report(snapshot(self.db), {"caisse_operations"}, self.user.email, True)]:
            self.assertEqual([row["id"] for row in options["funding_sessions"]], sorted([self.source.id, self.target.id]))
            self.assertIsNone(options["recommended_funding_id"])
            self.assertTrue(all(row["expected_cash"] is None for row in options["funding_sessions"]))

    def test_legacy_unattached_expenses_keep_author_and_time_matching(self):
        self.db.add_all([Expense(label="Old", amount=40, payment_method="Espèces", created_by_id=self.user.id),
                         Expense(label="Too old", amount=30, payment_method="Espèces", created_by_id=self.user.id,
                                 date=self.source.opened_at - timedelta(days=1))])
        self.db.commit()
        self.assertEqual((self.balance(), self.balance(self.target)), (960, 50))
        self.expense(20, cash_session_id=self.target.id)
        self.assertEqual((self.balance(), self.balance(self.target)), (960, 30))

    def test_insufficient_warning_requires_balance_permission_for_expenses_movements_and_mobile(self):
        self.user.role = "gestionnaire"
        self.db.add(RolePermission(role="gestionnaire", permission="caisse_operations", allowed=True))
        self.db.commit()
        self.assertEqual(self.expense(5000).funding_warning, "")
        self.assertEqual(self.movement(5000).funding_warning, "")
        detail = mobile_ops._apply(self.db, "cash_movement_create", {"type": "out", "amount": 5000, "reason": "Charge"}, self.user)
        self.assertNotIn("insuffisant", detail)
        self.assertLess(self.balance(), 0)

    def test_no_open_tills_preserves_original_behaviour(self):
        self.source.closed_at = self.target.closed_at = datetime.now(timezone.utc)
        self.db.commit()
        self.assertIsNone(self.expense().cash_session_id)
        self.assertIsNone(self.expense(cash_session_id=self.target.id).cash_session_id)
        self.assertEqual(cash.funding_options(self.db, self.user)["funding_sessions"], [])
        with self.assertRaises(HTTPException) as refused:
            self.movement()
        self.assertEqual(refused.exception.status_code, 400)

    def test_recorded_history_includes_cross_till_movements_once_and_only_the_author(self):
        own = self.movement(10, cash_session_id=self.source.id)
        other_till = self.movement(10, cash_session_id=self.target.id)
        self.db.add(CashMovement(session_id=self.source.id, user_id=self.other.id, type="in", amount=20, reason="Other author"))
        self.db.commit()
        rows = cash.recorded_movements(db=self.db, user=self.user)
        self.assertEqual({row.id for row in rows}, {own.id, other_till.id})
        self.assertEqual(len(rows), 2)
        yesterday = datetime.now(timezone.utc).date() - timedelta(days=1)
        self.assertEqual(cash.recorded_movements(date_from=yesterday, date_to=yesterday, db=self.db, user=self.user), [])
        with self.assertRaises(HTTPException) as refused:
            cash.recorded_movements(date_from=yesterday + timedelta(days=2), date_to=yesterday, db=self.db, user=self.user)
        self.assertEqual(refused.exception.status_code, 422)
        self.user.role = "gestionnaire"
        self.db.commit()
        self.assertTrue(all(row.amount is None for row in cash.recorded_movements(db=self.db, user=self.user)))

    def test_closed_manual_target_is_not_silently_changed(self):
        self.target.closed_at = datetime.now(timezone.utc)
        self.db.commit()
        with self.assertRaises(HTTPException) as refused:
            self.expense(cash_session_id=self.target.id)
        self.assertEqual(refused.exception.status_code, 409)

    def test_bank_expenses_corrections_and_offline_origin_stay_unchanged(self):
        self.target.opening_balance = 2000
        self.db.commit()
        bank_expense = accounting._new_expense(self.db, ExpenseCreate(label="Bank", amount=10, payment_method="Banque", bank_account_id=self.bank.id), self.user)
        self.assertIsNone(bank_expense.cash_session_id)
        self.assertEqual(self.movement(10, kind="correction").session_id, self.source.id)
        offline = accounting._new_expense(self.db, ExpenseCreate(label="Offline", amount=20, payment_method="Espèces"), self.user, source_session=self.source)
        self.assertEqual(offline.cash_session_id, self.source.id)

    def test_mobile_payload_manual_selection_and_snapshot(self):
        detail = mobile_ops._apply(self.db, "expense_create", {"label": "Phone", "amount": 100, "payment_method": "Espèces", "cash_session_id": self.target.id}, self.user)
        self.db.commit()
        self.assertIn("Dépense", detail)
        self.assertEqual(self.db.query(Expense).one().cash_session_id, self.target.id)
        data = report(snapshot(self.db), {"depenses_gerer", "soldes_consulter"}, self.user.email, True)
        self.assertEqual(data["recommended_funding_id"], self.source.id)
        self.assertEqual(len(data["funding_sessions"]), 2)

    def test_additive_expense_migration_is_idempotent_and_preserves_legacy(self):
        engine = create_engine("sqlite://")
        try:
            with engine.begin() as conn:
                conn.execute(text("CREATE TABLE expenses (id INTEGER PRIMARY KEY, label TEXT)"))
                conn.execute(text("INSERT INTO expenses VALUES (1, 'Legacy')"))
            with patch.object(migrate, "engine", engine):
                for _ in range(2):
                    migrate._add_column("expenses", "cash_session_id", migrate.COLUMNS["expenses"]["cash_session_id"])
            self.assertIn("cash_session_id", [column["name"] for column in inspect(engine).get_columns("expenses")])
            with engine.connect() as conn:
                self.assertEqual(conn.execute(text("SELECT label,cash_session_id FROM expenses")).one(), ("Legacy", None))
        finally:
            engine.dispose()
