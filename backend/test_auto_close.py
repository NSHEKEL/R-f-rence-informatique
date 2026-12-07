import json
import os
import tempfile
import unittest
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from sqlalchemy import create_engine, event, inspect, text
from sqlalchemy.orm import sessionmaker

from app import auto_close, migrate
from app.auth import create_access_token, get_current_user, record_activity
from app.database import Base
from app.models import CashSession, CompanySettings, Notification, OfflineEvent, OfflineSession, Sale, User
from app.routers import auth, cash
from app.schemas import CashSessionClose


def close_worker(url, now):
    engine = create_engine(url)
    try:
        with patch.object(auto_close.offline_store, "local_events_pending", return_value=False), patch.object(auto_close.remote_sales, "schedule"):
            return auto_close.close_due_sessions(sessionmaker(engine), now)
    finally:
        engine.dispose()


class AutomaticCloseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.engine = create_engine(f"sqlite:///{Path(self.temp.name) / 'shop.db'}", connect_args={"check_same_thread": False})
        self.addCleanup(self.engine.dispose)
        Base.metadata.create_all(self.engine)
        self.factory = sessionmaker(self.engine, expire_on_commit=False)
        self.db = self.factory()
        self.addCleanup(self.db.close)
        self.now = datetime(2026, 11, 9, 23, 30, tzinfo=timezone.utc)
        self.user = User(name="Seller", email="seller@test.invalid", role="vendeur", hashed_password="test-hash",
                         last_activity_at=self.now - timedelta(minutes=30))
        self.db.add_all([self.user, CompanySettings(name="Test", mobile_money_to_cash=False)])
        self.db.flush()
        self.till = CashSession(opened_by_id=self.user.id, opened_at=self.now - timedelta(hours=3),
                                business_day="2026-11-09", opening_balance=200000, note="Note initiale")
        self.db.add(self.till)
        self.db.flush()
        self.db.add(Sale(reference="AUTO-SALE", cash_session_id=self.till.id, total=50000, paid_amount=50000,
                         status="Payée", payment_method="Espèces"))
        self.db.commit()
        env = patch.dict(os.environ, {"EASYGEST_TIMEZONE": "Africa/Abidjan"})
        env.start(); self.addCleanup(env.stop)
        journal = patch.object(auto_close.offline_store, "local_events_pending", return_value=False)
        journal.start(); self.addCleanup(journal.stop)
        schedule = patch.object(auto_close.remote_sales, "schedule")
        self.schedule = schedule.start(); self.addCleanup(schedule.stop)

    def run_job(self, now=None):
        result = auto_close.close_due_sessions(self.factory, now or self.now)
        self.db.expire_all()
        return result

    def test_before_23_and_active_user_remain_open(self):
        self.assertEqual(self.run_job(self.now.replace(hour=22)), [])
        self.user.last_activity_at = self.now - timedelta(minutes=29, seconds=59)
        self.db.commit()
        self.assertEqual(self.run_job(), [])
        self.assertIsNone(self.till.closed_at)

    def test_inactive_closes_once_with_frozen_z_and_system_audit(self):
        self.assertEqual(self.run_job(), [self.till.id])
        self.assertEqual((self.till.expected_balance, self.till.closing_balance, self.till.difference), (250000, 250000, 0))
        self.assertIsNone(self.till.closed_by_id)
        self.assertIsNone(self.till.kept_balance)
        self.assertIsNone(self.till.remitted_amount)
        self.assertIn("Note initiale\nFermeture automatique – non comptée (système)", self.till.note)
        frozen = self.till.z_report
        self.assertEqual(json.loads(frozen)["counted_cash"], 250000)
        notification = self.db.query(Notification).one()
        self.assertEqual(notification.title, "Fermeture automatique de caisse")
        self.assertIn(self.user.name, notification.message)
        self.assertEqual(self.run_job(), [])
        self.assertEqual(self.till.z_report, frozen)
        self.db.query(Sale).one().total = 999999
        self.db.commit()
        self.assertEqual(cash.session_amounts(self.db, self.till).expected_cash, 250000)
        self.schedule.assert_called_once()

    def test_logout_closes_but_not_before_cutoff(self):
        self.user.last_activity_at = self.now - timedelta(minutes=1)
        with patch.object(auth, "datetime") as clock:
            clock.now.return_value = self.now
            auth.logout(self.db, self.user)
        self.assertEqual(self.run_job(self.now.replace(hour=22)), [])
        self.assertEqual(self.run_job(), [self.till.id])

    def test_previous_day_respects_activity_and_unknown_activity_uses_open_time(self):
        self.till.business_day = "2026-11-08"
        self.till.opened_at = self.now - timedelta(days=1)
        self.user.last_activity_at = self.now.replace(hour=10, minute=25)
        self.db.commit()
        self.assertEqual(self.run_job(self.now.replace(hour=10)), [])
        self.user.last_activity_at = None
        self.db.commit()
        self.assertEqual(self.run_job(self.now.replace(hour=10)), [self.till.id])

    def test_timezone_uses_shop_local_23(self):
        with patch.dict(os.environ, {"EASYGEST_TIMEZONE": "Asia/Kolkata"}):
            self.assertEqual(self.run_job(self.now.replace(hour=17, minute=29)), [])
            self.user.last_activity_at = self.now.replace(hour=16)
            self.till.opened_at = self.now.replace(hour=15)
            self.db.commit()
            self.assertEqual(self.run_job(self.now.replace(hour=17, minute=30)), [self.till.id])

    def test_already_closed_is_untouched(self):
        cash._close_session(self.db, self.till, CashSessionClose(closing_balance=250000, note="Manuelle"), self.user)
        self.db.commit()
        frozen = self.till.z_report
        self.assertEqual(self.run_job(), [])
        self.assertEqual(self.till.z_report, frozen)
        self.assertEqual(self.till.closed_by_id, self.user.id)

    def test_two_processes_close_once(self):
        with ProcessPoolExecutor(max_workers=2) as pool:
            workers = [pool.submit(close_worker, str(self.engine.url), self.now) for _ in range(2)]
            closed = [session_id for worker in workers for session_id in worker.result(timeout=60)]
        self.assertEqual(closed, [self.till.id])
        self.db.expire_all()
        self.assertEqual(self.db.query(Notification).count(), 1)
        self.assertEqual(self.till.expected_balance, 250000)

    def test_negative_expected_is_not_rewritten_or_treated_as_a_remittance(self):
        self.till.opening_balance = -300000
        self.db.commit()
        self.assertEqual(self.run_job(), [self.till.id])
        self.assertEqual(self.till.closing_balance, -250000)
        self.assertEqual(self.till.difference, 0)
        self.assertIsNone(self.till.remitted_amount)

    def test_pending_mapping_event_and_local_journal_skip_then_retry(self):
        mapping = OfflineSession(id="journal", device_id="device", user_id=self.user.id,
                                 cash_session_id=self.till.id, status="pending", opening_event_id="open")
        self.db.add(mapping); self.db.commit()
        self.assertEqual(self.run_job(), [])
        mapping.status = "open"
        self.db.add(OfflineEvent(id="event", device_id="device", user_id=self.user.id, session_id=mapping.id,
                                sequence=1, kind="sale", occurred_at=0, hash="hash", envelope="{}", state="received"))
        self.db.commit()
        self.assertEqual(self.run_job(), [])
        self.db.query(OfflineEvent).one().state = "applied"
        self.db.commit()
        with patch.object(auto_close.offline_store, "local_events_pending", return_value=True):
            self.assertEqual(self.run_job(), [])
        self.assertEqual(self.run_job(), [self.till.id])

    def test_unreadable_journal_defers_without_changes(self):
        with patch.object(auto_close.offline_store, "local_events_pending", side_effect=OSError("unreadable")):
            with self.assertLogs("app.auto_close", level="ERROR"):
                self.assertEqual(self.run_job(), [])
        self.assertIsNone(self.till.closed_at)
        self.assertEqual(self.run_job(), [self.till.id])

    def test_activity_is_authenticated_throttled_and_resets_logout(self):
        self.user.last_activity_at = None
        self.db.commit()
        token = create_access_token(self.user)
        statements = []
        def track(conn, cursor, statement, params, context, many):
            if statement.startswith("UPDATE users"):
                statements.append(statement)
        event.listen(self.engine, "before_cursor_execute", track)
        try:
            get_current_user(token, self.db)
            first = self.user.last_activity_at
            get_current_user(token, self.db)
            self.assertEqual(self.user.last_activity_at, first)
            self.assertEqual(len(statements), 1)
            auth.logout(self.db, self.user)
            record_activity(self.db, self.user)
            self.assertIsNone(self.user.logged_out_at)
        finally:
            event.remove(self.engine, "before_cursor_execute", track)

    def test_workers_are_not_started_in_tests(self):
        with patch.object(auto_close.threading, "Thread") as worker:
            auto_close.start()
            worker.assert_not_called()

    def test_additive_columns_preserve_existing_user_and_are_idempotent(self):
        engine = create_engine("sqlite://")
        self.addCleanup(engine.dispose)
        with engine.begin() as connection:
            connection.execute(text("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)"))
            connection.execute(text("INSERT INTO users VALUES (1, 'Legacy')"))
        with patch.object(migrate, "engine", engine):
            for _ in range(2):
                for name in ("last_activity_at", "logged_out_at"):
                    migrate._add_column("users", name, migrate.COLUMNS["users"][name])
        self.assertTrue({"last_activity_at", "logged_out_at"}.issubset({c["name"] for c in inspect(engine).get_columns("users")}))
        with engine.connect() as connection:
            self.assertEqual(connection.execute(text("SELECT name,last_activity_at,logged_out_at FROM users")).one(), ("Legacy", None, None))


if __name__ == "__main__":
    unittest.main()
