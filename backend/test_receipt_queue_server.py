import unittest
from concurrent.futures import ThreadPoolExecutor

from fastapi import Request

from app.models import Sale
import test_product_packagings as packs


class ReceiptQueueServerTests(unittest.TestCase):
    setUp = packs.ProductPackagingsTests.setUp
    call = packs.ProductPackagingsTests.call
    open = packs.ProductPackagingsTests.open
    grant = packs.ProductPackagingsTests.grant

    def test_three_tickets_replayed_once_keep_their_server_reference(self):
        references = []
        for index in range(3):
            payload = {"client_id": f"receipt-queue-{index}", "items": [{"product_id": self.product.id, "quantity": 1}]}
            first = self.call("/api/sales", "POST", payload, 201)
            second = self.call("/api/sales", "POST", payload, 201)
            self.assertEqual(first["id"], second["id"])
            self.assertEqual(first["reference"], second["reference"])
            references.append(first["reference"])
        self.assertEqual(len(set(references)), 3)
        self.assertEqual(self.db.query(Sale).count(), 3)

    def test_reconciliation_endpoint_requires_admin(self):
        from app.auth import require_admin
        from app.routers.sales import router
        route = next(route for route in router.routes if route.path.endswith("/reconcile-receipt"))
        self.assertIn(require_admin, [dependency.call for dependency in route.dependant.dependencies])

    def test_two_workstations_submit_and_replay_concurrently_without_duplicate_sales(self):
        from app.auth import get_current_user
        self.other.role = "admin"
        self.db.commit()

        def station_user(request: Request):
            return self.other if request.headers.get("x-test-station") == "second" else self.user

        self.app.dependency_overrides[get_current_user] = station_user
        response = self.client.post("/api/cash-sessions/open", json={"opening_balance": 500}, headers={"x-test-station": "second"})
        self.assertEqual(response.status_code, 201, response.text)

        def submit(station):
            return self.client.post("/api/sales", headers={"x-test-station": station}, json={
                "client_id": f"simultaneous-{station}",
                "items": [{"product_id": self.product.id, "quantity": 1}],
            })

        with ThreadPoolExecutor(max_workers=2) as workers:
            responses = list(workers.map(submit, ["first", "second", "first", "second"]))
        for response in responses:
            self.assertEqual(response.status_code, 201, response.text)
        self.assertEqual(len({response.json()["reference"] for response in responses}), 2)
        self.assertEqual(self.db.query(Sale).count(), 2)
        self.db.refresh(self.product)
        self.assertEqual(self.product.quantity, 198)
