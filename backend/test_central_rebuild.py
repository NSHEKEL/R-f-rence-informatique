"""Central rebuilt empty: sync recreates the lost installation and flags it
for a history replay instead of cutting the shop off."""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, ".")

_tmp = tempfile.mkdtemp()
os.environ["CENTRAL_DATA_DIR"] = _tmp
os.environ.pop("CENTRAL_DATABASE_URL", None)

from fastapi.testclient import TestClient  # noqa: E402
from app.central.seed import seed  # noqa: E402
from app.central.server import app  # noqa: E402

seed()
client = TestClient(app)


class CentralRebuild(unittest.TestCase):
    def test_sync_recreates_unknown_installation_with_resync_flag(self):
        uid = "uid-rebuild-test-00000001"
        answer = client.post("/api/central/public/sync", json={
            "installation_uid": uid, "token": "tok-x", "version": "2.18.68",
            "users_count": 2, "plan_code": "entreprise",
        })
        self.assertEqual(answer.status_code, 200, answer.text[:300])
        self.assertTrue(answer.json()["license"])

        from app.central.database import SessionLocal
        from app.central.models import Installation
        db = SessionLocal()
        row = db.query(Installation).filter(Installation.uid == uid).first()
        self.assertIsNotNone(row)
        self.assertTrue(row.resync_requested)
        self.assertEqual(row.token, "tok-x")
        db.close()

    def test_sync_bad_token_rejected_on_known_installation(self):
        uid = "uid-rebuild-test-00000002"
        first = client.post("/api/central/public/sync", json={
            "installation_uid": uid, "token": "tok-good", "version": "2.18.68",
        })
        self.assertEqual(first.status_code, 200, first.text[:200])
        second = client.post("/api/central/public/sync", json={
            "installation_uid": uid, "token": "tok-bad", "version": "2.18.68",
        })
        self.assertEqual(second.status_code, 401)

    def test_sync_after_mirror_recovery_applies_asserted_plan(self):
        uid = "uid-rebuild-plan-00000004"
        mirror = client.post("/api/central/public/mirror", json={
            "installation_uid": uid, "token": "tok-p",
            "users": [], "sales": [], "returns": [], "expenses": [],
        })
        self.assertEqual(mirror.status_code, 200, mirror.text[:200])
        sync = client.post("/api/central/public/sync", json={
            "installation_uid": uid, "token": "tok-p",
            "plan_code": "entreprise", "version": "2.18.70",
        })
        self.assertEqual(sync.status_code, 200, sync.text[:200])

        from app.central.database import SessionLocal
        from app.central.models import Installation, License, Plan
        db = SessionLocal()
        row = db.query(Installation).filter(Installation.uid == uid).first()
        license_ = db.query(License).filter(License.id == row.license_id).first()
        plan = db.query(Plan).filter(Plan.id == license_.plan_id).first()
        self.assertEqual(plan.code, "entreprise")
        db.close()

    def test_plan_correction_survives_replay_completion(self):
        uid = "uid-rebuild-plan-00000005"
        client.post("/api/central/public/mirror", json={
            "installation_uid": uid, "token": "tok-q",
            "users": [], "sales": [], "returns": [], "expenses": [],
        })
        # Replay ends long before the next check-in: the flag clears.
        from app.central.database import SessionLocal
        from app.central.models import Installation, License, Plan
        db = SessionLocal()
        row = db.query(Installation).filter(Installation.uid == uid).first()
        row.resync_requested = False
        db.commit()
        db.close()

        sync = client.post("/api/central/public/sync", json={
            "installation_uid": uid, "token": "tok-q", "plan_code": "entreprise",
        })
        self.assertEqual(sync.status_code, 200, sync.text[:200])
        db = SessionLocal()
        row = db.query(Installation).filter(Installation.uid == uid).first()
        license_ = db.query(License).filter(License.id == row.license_id).first()
        plan = db.query(Plan).filter(Plan.id == license_.plan_id).first()
        self.assertEqual(plan.code, "entreprise")
        self.assertFalse(row.plan_recovery_pending)
        db.close()

    def test_plan_correction_never_overrides_suspended_license(self):
        uid = "uid-rebuild-plan-00000006"
        client.post("/api/central/public/mirror", json={
            "installation_uid": uid, "token": "tok-r",
            "users": [], "sales": [], "returns": [], "expenses": [],
        })
        from app.central.database import SessionLocal
        from app.central.models import Installation, License
        db = SessionLocal()
        row = db.query(Installation).filter(Installation.uid == uid).first()
        first_license = row.license_id
        license_ = db.query(License).filter(License.id == first_license).first()
        license_.status = "suspended"
        db.commit()
        db.close()

        client.post("/api/central/public/sync", json={
            "installation_uid": uid, "token": "tok-r", "plan_code": "entreprise",
        })
        db = SessionLocal()
        row = db.query(Installation).filter(Installation.uid == uid).first()
        self.assertEqual(row.license_id, first_license)
        self.assertTrue(row.plan_recovery_pending)
        db.close()

    def test_short_uid_still_rejected(self):
        answer = client.post("/api/central/public/sync", json={
            "installation_uid": "short", "token": "tok-x",
        })
        self.assertEqual(answer.status_code, 404)


    def test_mirror_recreates_unknown_installation_and_returns_code(self):
        uid = "uid-rebuild-mirror-00000003"
        answer = client.post("/api/central/public/mirror", json={
            "installation_uid": uid, "token": "tok-m",
            "users": [{"email": "vendeur@shop.ci", "name": "Vendeur"}],
            "sales": [], "returns": [], "expenses": [],
        })
        self.assertEqual(answer.status_code, 200, answer.text[:300])
        self.assertTrue(answer.json()["code"])

        from app.central.database import SessionLocal
        from app.central.models import Installation
        db = SessionLocal()
        row = db.query(Installation).filter(Installation.uid == uid).first()
        self.assertIsNotNone(row)
        self.assertTrue(row.resync_requested)
        db.close()


if __name__ == "__main__":
    unittest.main()
