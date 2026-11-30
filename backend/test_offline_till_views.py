import unittest
from contextlib import nullcontext
from datetime import datetime, timezone
from unittest.mock import Mock, patch

from app.offline_broker import BrokerError, OfflineBroker
from app.schemas import CashSessionDetail, CashSessionZ


class OfflineTillViewTests(unittest.TestCase):
    def setUp(self):
        enabled = patch("app.offline_broker.OFFLINE_OPERATIONS_ENABLED", True)
        enabled.start()
        self.addCleanup(enabled.stop)
        self.broker = OfflineBroker.__new__(OfflineBroker)
        self.broker.identity = {"scope": "shop", "user_id": 1}
        self.broker.online = False
        self.broker.store = Mock()
        self.broker.store.connection.return_value = nullcontext(None)
        self.broker.store.events.return_value = []
        self.broker.store.clock.return_value = datetime(2026, 11, 28, 15, tzinfo=timezone.utc).timestamp()
        self.rights = {"caisse", "soldes_consulter", "caisse_z"}
        self.user = {"id": 1, "name": "Caissier", "email": "cashier@example.test", "role": "vendeur", "active": True}
        self.claims = {"iss": "shop", "sub": "1", "user": self.user}
        self.broker._auth = Mock(return_value=({}, self.claims, self.rights))
        self.session = {"uuid": "original", "id": -17, "server_session_id": 7, "superseded": True,
                        "opened_at": "2026-11-28T08:00:00+00:00", "closed_at": "2026-11-28T12:00:00+00:00",
                        "opening_balance": 170000, "note": "Clôture", "mobile_money_to_cash": False,
                        "closing": {"closing_balance": 170200, "difference": 0, "kept_balance": 200, "remitted_amount": 170000},
                        "baseline": {"id": 7, "business_day": "2026-11-28", "expected_cash": 170200,
                                     "payments": {"Espèces": 200}, "total_sales": 200,
                                     "sales": [{"id": 2, "reference": "ORIGINAL", "total": 200}],
                                     "expenses": [{"amount": 37}], "deposits_total": 500}}
        self.key = "session:shop:1"
        self.values = {self.key: self.session, "cache:" + self.key + ":/cash-sessions/current": None}
        self.broker.store.get.side_effect = lambda db, key, default=None: self.values.get(key, default)

    def today(self):
        return self.broker.request("GET", "/cash-sessions/today")

    def test_closed_detail_uses_server_mask_without_closure_permissions(self):
        self.rights.remove("caisse_z")
        actual = self.today()
        print("CLOSURE_MASK_PROBE opening=" + str(actual["opening_balance"]) + " closing=" + str(actual["closing_balance"]), flush=True)
        expected = CashSessionDetail(id=-17, opened_at=self.session["opened_at"], closed_at=self.session["closed_at"], business_day="2026-11-28", opened_by=self.user, note="Clôture").model_dump(mode="json")
        for field in ("opening_balance", "closing_balance", "expected_balance", "expected_cash", "difference", "cash_sales", "total_sales", "deposits_total", "sales", "expenses", "payments", "payment_groups", "kept_balance", "remitted_amount"):
            self.assertEqual(actual.get(field), expected[field], field)
        for permission in ("caisse_z", "clotures_consulter"):
            self.rights.add(permission)
            self.assertEqual(self.today()["closing_balance"], 170200)
            self.rights.remove(permission)
        self.rights.update({"caisse_z"})
        self.rights.remove("soldes_consulter")
        hidden = self.today()
        self.assertIsNone(hidden["closing_balance"])
        self.assertEqual(hidden["sales"], [])
        self.assertEqual(self.session["closing"]["closing_balance"], 170200)

    def test_movement_endpoint_keeps_its_own_amount_permissions(self):
        self.broker.store.events.return_value = [{"state": "applied", "envelope": {"event": {
            "session_id": "original", "id": "00000000-0000-0000-0000-000000000002", "kind": "movement",
            "occurred_at": self.broker.store.clock.return_value, "device_id": "device",
            "payload": {"type": "in", "amount": 37, "reason": "ORIGINAL"}}}}]
        self.rights.remove("caisse_z")
        self.assertNotIn("movements", self.today())
        self.assertEqual(self.broker.request("GET", "/cash-sessions/-17/movements")[0]["amount"], 37)
        self.rights.remove("soldes_consulter")
        self.assertIsNone(self.broker.request("GET", "/cash-sessions/-17/movements")[0]["amount"])

    def test_closed_today_uses_server_business_day_and_corrected_utc_clock(self):
        self.assertIsNotNone(self.today())
        self.broker.store.clock.return_value += 86400
        print("NEXT_DAY_PROBE today_present=" + str(self.today() is not None), flush=True)
        self.assertIsNone(self.today())
        self.assertIsNone(self.broker.request("GET", "/cash-sessions/current"))
        self.assertEqual(len(self.broker.request("GET", "/cash-sessions")), 1)
        self.session.update(closed_at=None, superseded=False)
        self.assertIsNotNone(self.today())
        self.session.update(closed_at="2026-11-28T12:00:00+00:00", superseded=True)
        self.broker.store.clock.return_value -= 86400
        self.session["opened_at"] = "2026-11-27T23:00:00+00:00"
        self.assertEqual(self.today()["business_day"], "2026-11-28")
        self.session["baseline"]["business_day"] = ""
        self.assertIsNone(self.today())
        self.session["baseline"] = {}
        self.session["opened_at"] = "2026-11-28T08:00:00+00:00"
        self.assertIsNotNone(self.today())
        self.broker.store.clock.return_value += 86400
        self.assertIsNone(self.today())

    def test_closed_journal_without_server_z_is_explicitly_unavailable(self):
        with self.assertRaises(BrokerError) as missing:
            self.broker.request("GET", "/cash-sessions/-17/z")
        self.assertEqual(missing.exception.status, 503)
        self.assertIn("État Z", missing.exception.message)
        self.assertIsNotNone(self.today())
        self.broker.store.append.assert_not_called()

    def test_cached_mapped_z_has_server_shape_and_identity(self):
        path = "cache:" + self.key + ":/cash-sessions/7/z"
        self.values[path] = CashSessionZ(session_id=7, closed_at=self.session["closed_at"], opening_balance=170000, expected_cash=170200, deposits=[{"id": 1, "bank": "BANQUE", "amount": 500, "status": "validated"}]).model_dump(mode="json")
        for session_id in (-17, 7):
            report = self.broker.request("GET", f"/cash-sessions/{session_id}/z")
            self.assertEqual(CashSessionZ.model_validate(report).session_id, 7)
            self.assertEqual(report["deposits"][0]["amount"], 500)
        for bad in ({"id": -17, "expected_cash": 170200}, {"session_id": 999, "deposits": []}, {"session_id": 7, "closed_at": None}):
            self.values[path] = bad
            with self.assertRaises(BrokerError) as invalid:
                self.broker.request("GET", "/cash-sessions/-17/z")
            self.assertEqual(invalid.exception.status, 503)
        self.rights.remove("caisse_z")
        with self.assertRaises(BrokerError) as forbidden:
            self.broker.request("GET", "/cash-sessions/-17/z")
        self.assertEqual(forbidden.exception.status, 403)


if __name__ == "__main__":
    unittest.main()
