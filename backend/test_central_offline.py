import json
import sqlite3
import tempfile
import threading
import time
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from jose import jwt
from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.central.database import Base, get_db
from app.central.models import Client, Installation, MirrorExclusion, MirrorOperationLock, MirrorSale
from app.central import offline_sales, operation_locks
from app.central.routers import console, mobile, provisioning
from app.central.schemas import MirrorRequest
from app.offline_crypto import AUDIENCE, digest, fingerprint, private_key, public_key, sign
from types import SimpleNamespace


class CentralOfflineTests(unittest.TestCase):
    def test_mobile_update_uses_highest_recent_version_and_falls_back_to_all(self):
        now = datetime.now(timezone.utc).replace(tzinfo=None)
        client = self.db.get(Client, self.installation.client_id)
        self.installation.version = "2.18.9"
        self.installation.last_seen = now
        recent = Installation(client_id=client.id, uid="recent-version", token="test", version="v2.18.65", last_seen=now - timedelta(days=20))
        stale = Installation(client_id=client.id, uid="stale-version", token="test", version="99.0.0", last_seen=now - timedelta(days=31))
        other = Client(company="Other client")
        self.db.add(other)
        self.db.flush()
        self.db.add_all([recent, stale, Installation(client_id=other.id, uid="other-version", token="test", version="999.0.0", last_seen=now)])
        self.db.commit()
        with patch.object(mobile.updater, "latest_release", return_value=SimpleNamespace(version="v2.18.65", notes="")), patch.object(mobile.updater, "asset_url_exists", return_value=True):
            status = mobile.mobile_update((None, client), self.db)
            self.assertEqual(status.current_version, "v2.18.65")
            self.assertFalse(status.available)
            recent.last_seen = self.installation.last_seen = now - timedelta(days=31)
            self.db.commit()
            self.assertEqual(mobile.mobile_update((None, client), self.db).current_version, "99.0.0")
            stale.last_seen = now
            stale.version = ""
            self.db.commit()
            self.assertEqual(mobile.mobile_update((None, client), self.db).current_version, "")

    def test_concurrent_upload_and_exclusion_serialize_both_commit_orders(self):
        token = self.delegate().json()["token"]
        client_id, installation_uid = self.installation.client_id, self.installation.uid
        self.db.rollback()
        for first_kind in ("upload", "exclude"):
            with self.subTest(first=first_kind), tempfile.TemporaryDirectory() as folder:
                path = Path(folder) / "central.sqlite3"
                with self.db.get_bind().connect() as source, closing(sqlite3.connect(path)) as target:
                    source.connection.driver_connection.backup(target)
                engine = create_engine(f"sqlite:///{path}", connect_args={"check_same_thread": False, "timeout": 10})
                try:
                    envelope = self.event()
                    operation_id = envelope["event"]["id"]
                    exclusion = {"operation_id": operation_id, "actor_id": 1, "reason": "Original conservé", "reviewed_at": time.time(), "event_hash": digest(envelope["event"])}
                    acquired, release, attempted, passed = (threading.Event() for _ in range(4))
                    worker = threading.local()
                    original = operation_locks.lock_operations
                    def observed(*args, **kwargs):
                        if worker.kind == first_kind:
                            original(*args, **kwargs)
                            acquired.set()
                            self.assertTrue(release.wait(10))
                        else:
                            attempted.set()
                            original(*args, **kwargs)
                            passed.set()
                    def run(kind):
                        worker.kind = kind
                        with Session(engine, autoflush=False) as db:
                            if kind == "upload":
                                return offline_sales.upload(db, offline_sales.UploadRequest(token=token, events=[envelope]))
                            return provisioning.mirror(MirrorRequest(installation_uid=installation_uid, token="installation-test-only", offline_exclusions=[exclusion]), db=db)
                    with patch.object(offline_sales, "lock_operations", side_effect=observed), patch.object(provisioning, "lock_operations", side_effect=observed), ThreadPoolExecutor(max_workers=2) as pool:
                        first = pool.submit(run, first_kind)
                        try:
                            self.assertTrue(acquired.wait(10))
                            second = pool.submit(run, "exclude" if first_kind == "upload" else "upload")
                            self.assertTrue(attempted.wait(10))
                            self.assertFalse(passed.wait(.15), "second transaction read before the UUID lock was released")
                        finally:
                            release.set()
                        first.result(timeout=15)
                        second.result(timeout=15)
                    with Session(engine) as db:
                        row = db.query(MirrorSale).filter_by(operation_id=operation_id).one()
                        self.assertTrue(row.excluded)
                        self.assertEqual((row.total, json.loads(row.offline_original)), (1750, envelope))
                        self.assertEqual(db.query(MirrorOperationLock).count(), 1)
                        self.assertEqual(db.query(MirrorExclusion).count(), 1)
                        shop = db.get(Client, client_id)
                        self.assertEqual(mobile._visible(db, SimpleNamespace(role="admin"), shop).count(), 0)
                        stats = console.magasins_stats(client_id, db=db, _=SimpleNamespace())
                        self.assertEqual(sum(item.chiffre_affaires for item in stats), 0)
                    print(f"CENTRAL_EXCLUSION_SERIALIZED first={first_kind} second_waited=True rows=1 excluded=True mobile=0 console=0 original_preserved=True")
                finally:
                    engine.dispose()

    def test_empty_or_rejected_upload_does_not_leave_uuid_guards(self):
        token = self.delegate().json()["token"]
        self.assertEqual(self.client.post("/api/central/public/offline/events", json={"token": token, "events": []}).json()["accepted"], [])
        envelope = self.event()
        envelope["signature"] = sign(private_key(), envelope["event"])
        response = self.client.post("/api/central/public/offline/events", json={"token": token, "events": [envelope]})
        self.assertEqual(response.status_code, 403)
        self.assertEqual(self.db.query(MirrorOperationLock).count(), 0)
        envelope["event"]["id"] = "invalid-" * 100
        with patch.object(offline_sales, "lock_operations") as lock:
            response = self.client.post("/api/central/public/offline/events", json={"token": token, "events": [envelope]})
            self.assertEqual(response.status_code, 403)
            lock.assert_not_called()

    def test_exclusion_is_idempotent_before_or_after_receipt_and_survives_canonical_upload(self):
        token = self.delegate().json()["token"]
        for exclude_first in (False, True):
            with self.subTest(exclude_first=exclude_first):
                envelope = self.event()
                operation_id = envelope["event"]["id"]
                upload = {"token": token, "events": [envelope]}
                exclusion = {"operation_id": operation_id, "actor_id": 1, "reason": "Pièces vérifiées, compte supprimé", "reviewed_at": time.time(), "event_hash": digest(envelope["event"])}
                body = {"installation_uid": self.installation.uid, "token": "installation-test-only", "offline_exclusions": [exclusion]}
                if not exclude_first:
                    self.assertEqual(self.client.post("/api/central/public/offline/events", json=upload).status_code, 200)
                    forbidden = self.client.post("/api/central/public/mirror", json={**body, "token": "wrong"})
                    self.assertEqual(forbidden.status_code, 401)
                for _ in range(2):
                    result = self.client.post("/api/central/public/mirror", json=body)
                    self.assertEqual(result.status_code, 200, result.text)
                    self.assertEqual(result.json()["excluded_operations"], [operation_id])
                if exclude_first:
                    self.assertEqual(self.db.query(MirrorSale).filter_by(operation_id=operation_id).count(), 0)
                self.assertEqual(self.db.query(MirrorExclusion).filter_by(operation_id=operation_id).count(), 1)
                self.assertEqual(self.client.post("/api/central/public/offline/events", json=upload).status_code, 200)
                canonical = {"installation_uid": self.installation.uid, "token": "installation-test-only", "sales": [{"reference": "VNT-"+operation_id, "operation_id": operation_id, "total": 1750, "status": "Payée"}]}
                self.assertEqual(self.client.post("/api/central/public/mirror", json=canonical).status_code, 200)
                self.db.expire_all()
                row = self.db.query(MirrorSale).filter_by(operation_id=operation_id).one()
                self.assertTrue(row.excluded)
                self.assertEqual(row.total, 1750)
                self.assertEqual(json.loads(row.offline_original), envelope)
                self.assertEqual(json.loads(row.exclusion)["event_hash"], exclusion["event_hash"])
                self.assertEqual(mobile._visible(self.db, SimpleNamespace(role="admin"), self.installation.client).count(), 0)
                stats = console.magasins_stats(self.installation.client_id, db=self.db, _=SimpleNamespace())
                self.assertEqual(len(stats), 1)
                self.assertEqual((stats[0].ventes, stats[0].chiffre_affaires, stats[0].ventes_jour, stats[0].ca_jour, stats[0].top_produits, stats[0].derniere_vente), (0,0,0,0,[],None))
        print("CENTRAL_REVIEW_EXCLUSION_OK no_fabricated_sale=True before_or_after_receipt=True replay_idempotent=True canonical_cannot_restore=True originals_retained=True mobile_visible=0 console_revenue=0")

    def test_exclusion_without_receipt_is_not_a_sale_and_other_sales_stay_visible(self):
        operation_id = str(uuid.uuid4())
        exclusion = {"operation_id":operation_id,"actor_id":1,"reason":"Ticket jamais reçu","reviewed_at":time.time(),"event_hash":"a"*64}
        body = {"installation_uid":self.installation.uid,"token":"installation-test-only","offline_exclusions":[exclusion,exclusion]}
        result = self.client.post("/api/central/public/mirror", json=body)
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(self.db.query(MirrorSale).count(), 0)
        self.assertEqual(self.db.query(MirrorExclusion).count(), 1)
        stats = console.magasins_stats(self.installation.client_id, db=self.db, _=SimpleNamespace())[0]
        self.assertEqual((stats.ventes,stats.chiffre_affaires), (0,0))
        normal = {"reference":"REELLE","operation_id":str(uuid.uuid4()),"total":1750,"status":"Payée","items":[{"name":"Lait","quantity":0.5}]}
        self.assertEqual(self.client.post("/api/central/public/mirror", json={**body,"offline_exclusions":[],"sales":[normal]}).status_code, 200)
        stats = console.magasins_stats(self.installation.client_id, db=self.db, _=SimpleNamespace())[0]
        self.assertEqual((stats.ventes,stats.chiffre_affaires,stats.top_produits), (1,1750,[{"name":"Lait","quantity":0.5}]))
        self.assertEqual(mobile._visible(self.db, SimpleNamespace(role="admin"), self.installation.client).count(), 1)

    def test_exclusion_migration_is_additive_and_repeatable(self):
        from app.central import seed
        legacy = create_engine("sqlite://")
        self.addCleanup(legacy.dispose)
        with legacy.begin() as conn:
            conn.execute(text("CREATE TABLE mirror_sales (id INTEGER PRIMARY KEY, client_id INTEGER, reference VARCHAR, total FLOAT)"))
            conn.execute(text("INSERT INTO mirror_sales (id,client_id,reference,total) VALUES (1,1,'original',1750)"))
        with patch.object(seed, "engine", legacy):
            seed._add_missing_columns()
            seed._add_missing_columns()
        Base.metadata.create_all(legacy)
        Base.metadata.create_all(legacy)
        with legacy.connect() as conn:
            self.assertEqual(tuple(conn.execute(text("SELECT reference,total,excluded,exclusion FROM mirror_sales")).one()), ("original",1750,0,""))
            self.assertEqual(conn.execute(text("SELECT count(*) FROM mirror_exclusions")).scalar(), 0)
            self.assertEqual(conn.execute(text("SELECT count(*) FROM mirror_operation_locks")).scalar(), 0)

    def setUp(self):
        engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(engine)
        self.db = Session(engine)
        self.addCleanup(self.db.close)
        client = Client(company="Boutique test")
        self.db.add(client)
        self.db.flush()
        self.installation = Installation(client_id=client.id, uid="offline-shop-test", token="installation-test-only")
        self.db.add(self.installation)
        self.db.commit()
        self.shop_key = private_key()
        self.device_key = private_key()
        self.central_key = private_key()
        self.addCleanup(patch.stopall)
        patch("app.central.security.license_private_key", return_value=self.central_key).start()
        patch("app.central.offline_sales.license_private_key", return_value=self.central_key).start()
        self.device = str(uuid.uuid4())
        now = int(time.time())
        self.grant = jwt.encode({"jti": str(uuid.uuid4()), "iss": self.installation.uid, "aud": AUDIENCE, "sub": "7",
            "device_id": self.device, "cnf": fingerprint(public_key(self.device_key)), "permissions": ["caisse", "vente_nouvelle"],
            "auth_at": now, "iat": now, "exp": now + 86400, "user": {"email": "seller@test.invalid", "name": "Vendeur test"}}, self.shop_key, algorithm="RS256")
        app = FastAPI()
        app.include_router(provisioning.router)
        app.dependency_overrides[get_db] = lambda: self.db
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

    def delegate(self, token="installation-test-only"):
        return self.client.post("/api/central/public/offline/delegate", json={"installation_uid": self.installation.uid,
            "token": token, "public_key": public_key(self.shop_key), "device_public_key": public_key(self.device_key), "grant": self.grant})

    def event(self):
        event_id = str(uuid.uuid4())
        event = {"id": event_id, "v": 1, "device_id": self.device, "scope": self.installation.uid, "user_id": 7,
            "session_id": str(uuid.uuid4()), "sequence": 2, "kind": "sale", "grant": self.grant, "occurred_at": time.time(),
            "payload": {"sale": {"client_id": event_id, "payment_method": "Mobile Money", "items": [{"product_id": 1, "quantity": 0.5, "unit_price": 3500}]},
                "snapshot": {"reference": "HL-" + event_id, "total": 1750, "items": [{"name": "Lait", "quantity": 0.5, "unit_price": 3500}]}}}
        return {"event": event, "signature": sign(self.device_key, event)}

    def test_poste_first_then_shop_is_one_sale_and_preserves_original(self):
        delegated = self.delegate()
        self.assertEqual(delegated.status_code, 200, delegated.text)
        token = delegated.json()["token"]
        self.assertNotIn("installation-test-only", token)
        envelope = self.event()
        event_id = envelope["event"]["id"]
        for _ in range(2):
            response = self.client.post("/api/central/public/offline/events", json={"token": token, "events": [envelope]})
            self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(self.db.query(MirrorSale).one().provisional)
        canonical = {"installation_uid": self.installation.uid, "token": "installation-test-only", "sales": [{"reference": "VNT-2026-0001",
            "operation_id": event_id, "total": 1750, "status": "Payée", "payment_method": "Mobile Money", "seller_email": "seller@test.invalid", "items": []}]}
        with patch("app.central.events.publish"), patch("app.central.routers.provisioning._notify_new_sales", create=True):
            response = self.client.post("/api/central/public/mirror", json=canonical)
        self.assertEqual(response.status_code, 200, response.text)
        row = self.db.query(MirrorSale).one()
        self.assertFalse(row.provisional)
        self.assertEqual(row.reference, "VNT-2026-0001")
        self.assertEqual(json.loads(row.offline_original), envelope)
        response = self.client.post("/api/central/public/offline/events", json={"token": token, "events": [envelope]})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(self.db.query(MirrorSale).count(), 1)
        self.assertEqual(self.db.query(MirrorSale).one().total, 1750)
        self.assertFalse(self.db.query(MirrorSale).one().provisional)
        print("CENTRAL_OFFLINE_DEDUPE_OK poste_then_shop_then_poste rows=1 total=1750 original_preserved=True")

    def test_empty_forged_other_device_and_changed_uuid_are_rejected(self):
        self.assertEqual(self.delegate("wrong-installation-token").status_code, 401)
        token = self.delegate().json()["token"]
        self.assertEqual(self.client.post("/api/central/public/offline/events", json={"token": token, "events": []}).json()["accepted"], [])
        envelope = self.event()
        wrong = {**envelope, "signature": sign(private_key(), envelope["event"])}
        self.assertEqual(self.client.post("/api/central/public/offline/events", json={"token": token, "events": [wrong]}).status_code, 403)
        self.assertEqual(self.client.post("/api/central/public/offline/events", json={"token": token, "events": [envelope]}).status_code, 200)
        envelope["event"]["payload"]["snapshot"]["total"] = 99999
        envelope["signature"] = sign(self.device_key, envelope["event"])
        self.assertEqual(self.client.post("/api/central/public/offline/events", json={"token": token, "events": [envelope]}).status_code, 409)
        self.assertEqual(self.db.query(MirrorSale).one().total, 1750)
