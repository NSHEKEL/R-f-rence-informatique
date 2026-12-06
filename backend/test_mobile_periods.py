import unittest
from datetime import datetime, timezone
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.central.database import Base, get_db
from app.central.models import Client, Installation, MirrorExpense, MirrorReturn, MirrorSale, MirrorUser
from app.central.routers import mobile


class MobilePeriodTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
        Base.metadata.create_all(self.engine)
        self.db = Session(self.engine)
        self.shop = Client(company="Shop")
        other = Client(company="Other")
        self.db.add_all([self.shop, other])
        self.db.flush()
        self.user = MirrorUser(client_id=self.shop.id, email="seller@test.invalid", role="vendeur")
        self.db.add(self.user)
        for reference, when, total in [("BEFORE", datetime(2026, 1, 31, 23, 59), 90),
                                       ("START", datetime(2026, 2, 1), 100),
                                       ("END", datetime(2026, 2, 28, 23, 59, 59, 999999), 200),
                                       ("AFTER", datetime(2026, 3, 1), 900)]:
            self.db.add(MirrorSale(client_id=self.shop.id, reference=reference, date=when,
                                   total=total, seller_email=self.user.email))
        self.db.add_all([
            MirrorSale(client_id=self.shop.id, reference="OTHER-USER", date=datetime(2026, 2, 2), total=50, seller_email="other@test.invalid"),
            MirrorSale(client_id=other.id, reference="OTHER-SHOP", date=datetime(2026, 2, 2), total=999, seller_email=self.user.email),
            MirrorReturn(client_id=self.shop.id, reference="R", date=datetime(2026, 2, 10), total=30, seller_email=self.user.email),
            MirrorReturn(client_id=self.shop.id, reference="R-OTHER", date=datetime(2026, 2, 10), total=10, seller_email="other@test.invalid"),
            MirrorReturn(client_id=other.id, reference="R-SHOP", date=datetime(2026, 2, 10), total=999, seller_email=self.user.email),
        ])
        self.db.commit()
        app = FastAPI()
        app.include_router(mobile.router)
        app.dependency_overrides[get_db] = lambda: self.db
        app.dependency_overrides[mobile.current_mobile] = lambda: (self.user, self.shop)
        self.client = TestClient(app)
        self.params = {"date_from": "2026-02-01", "date_to": "2026-02-28"}

    def tearDown(self):
        self.client.close()
        self.db.close()
        self.engine.dispose()

    def test_treasury_totals_follow_selected_installation_and_seller_scope(self):
        self.db.add_all([Installation(uid="first", client_id=self.shop.id, token="test-first"), Installation(uid="second", client_id=self.shop.id, token="test-second")])
        for model in (MirrorSale, MirrorReturn):
            self.db.query(model).update({model.installation_uid: "first"})
        self.db.add_all([
            MirrorSale(client_id=self.shop.id, installation_uid="second", reference="SECOND", date=datetime(2026, 2, 2), total=999, seller_email=self.user.email),
            MirrorExpense(client_id=self.shop.id, installation_uid="first", remote_id=1, date=datetime(2026, 2, 2), amount=15, seller_email=self.user.email),
            MirrorExpense(client_id=self.shop.id, installation_uid="first", remote_id=2, date=datetime(2026, 2, 2), amount=25, seller_email="other@test.invalid"),
        ])
        self.db.commit()
        result = self.get("treasury", installation_uid="first", **self.params)
        self.assertEqual(result["totals"]["sales"], 270)
        self.assertEqual(result["totals"]["expenses"], 15)
        self.user.role = "admin"
        self.db.commit()
        result = self.get("treasury", installation_uid="first", **self.params)
        self.assertEqual(result["totals"]["sales"], 310)
        self.assertEqual(result["totals"]["expenses"], 40)
        self.assertEqual(self.client.get("/api/central/mobile/treasury?installation_uid=unknown").status_code, 404)

    def get(self, route, **params):
        response = self.client.get("/api/central/mobile/" + route, params=params)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def test_inclusive_dates_sort_and_visibility(self):
        rows = self.get("sales", **self.params, sort="asc")
        self.assertEqual([row["reference"] for row in rows], ["START", "END"])
        rows = self.get("sales", **self.params)
        self.assertEqual([row["reference"] for row in rows], ["END", "START"])
        self.assertEqual(len(self.get("returns", **self.params)), 1)
        self.user.role = "admin"
        self.db.commit()
        self.assertEqual(len(self.get("sales", **self.params)), 3)

    def test_accounting_net_returns_and_scope(self):
        totals = self.get("accounting", **self.params, sort="desc")
        self.assertEqual(totals["period_total"], 270)
        self.assertEqual(totals["period_count"], 2)
        self.assertEqual(totals["returns_total"], 30)
        self.assertEqual([row["day"] for row in totals["days"]], ["2026-02-28", "2026-02-10", "2026-02-01"])
        self.user.role = "admin"
        self.db.commit()
        self.assertEqual(self.get("accounting", **self.params)["period_total"], 310)

    def test_expenses_filter_before_limit_and_pagination(self):
        for index in range(510):
            self.db.add(MirrorExpense(client_id=self.shop.id, remote_id=index, date=datetime(2026, 3, 1), amount=99, seller_email=self.user.email))
        for index in range(503):
            self.db.add(MirrorExpense(client_id=self.shop.id, remote_id=1000 + index, date=datetime(2026, 2, 1), amount=2, seller_email=self.user.email))
        self.db.add(MirrorExpense(client_id=self.shop.id, remote_id=9999, date=datetime(2026, 2, 1), amount=999, seller_email="other@test.invalid"))
        self.db.commit()
        data = self.get("expenses", **self.params)
        self.assertEqual(len(data["items"]), 500)
        self.assertEqual(data["count"], 503)
        self.assertEqual(data["total"], 1006)
        self.assertTrue(data["has_more"])
        tail = self.get("expenses", **self.params, offset=500)
        self.assertEqual(len(tail["items"]), 3)
        self.assertFalse(tail["has_more"])

    def test_invalid_empty_and_legacy_days(self):
        for route in ["sales", "returns", "accounting", "expenses"]:
            for params in [{"date_from": "bad"}, {"date_from": "2026-03-01", "date_to": "2026-02-01"}, {"sort": "invalid"}]:
                self.assertEqual(self.client.get("/api/central/mobile/" + route, params=params).status_code, 422)
        self.assertEqual(self.get("accounting", date_from="2020-01-01", date_to="2020-01-01")["period_total"], 0)
        self.assertEqual(self.get("expenses", date_from="2020-01-01", date_to="2020-01-01")["items"], [])
        with patch.object(mobile, "utcnow", return_value=datetime(2026, 2, 28, tzinfo=timezone.utc)):
            self.assertEqual(self.get("accounting", days=1)["period_total"], 1100)
            self.assertEqual(self.get("accounting", **self.params, days=1)["period_total"], 270)
        self.assertEqual(len(self.get("sales")), 4)


if __name__ == "__main__":
    unittest.main()
