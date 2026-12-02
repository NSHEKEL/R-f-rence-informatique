import json
import sqlite3
import sys
import time
import unittest
import urllib.error
import urllib.request
import uuid
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import Mock

import test_offline_workstation as workstation


@unittest.skipUnless(sys.platform == "win32", "Scénario serveur et poste Windows / DPAPI")
class OfflineTillOwnershipTests(unittest.TestCase):
    setUp = workstation.WorkstationRestartTests.setUp
    shutdown = workstation.WorkstationRestartTests.shutdown
    start = workstation.WorkstationRestartTests.start
    stop = workstation.WorkstationRestartTests.stop
    http = workstation.WorkstationRestartTests.http
    command = workstation.WorkstationRestartTests.command

    def prepare(self, owner="same", provisional=False):
        self.start("server")
        self.start("poste")
        self.server = f"http://127.0.0.1:{self.ports['server']}"
        self.admin = self.http("server", "/auth/login", {"email": "admin", "password": "admin123"})["access_token"]
        identity = self.http("server", "/offline/identity", token=self.admin)
        account = self.command("login", server=self.server, email="admin", password="admin123", trusted_fingerprint=identity["fingerprint"])
        self.assertTrue(account["offline_ready"])
        self.device = self.http("poste", "/local-offline/bootstrap", {})["device_id"]
        self.product = self.http("server", "/products", {"name": "Article caisse", "sku": "TILL-OWNERSHIP", "quantity": 20, "sale_price": 100}, self.admin)
        self.original = None
        if not provisional:
            headers = {"Content-Type": "application/json", "Authorization": "Bearer " + self.admin, "X-Workstation-Name": self.device if owner == "same" else owner}
            request = urllib.request.Request(self.server + "/api/cash-sessions/open", data=json.dumps({"opening_balance": 170000}).encode(), headers=headers)
            with urllib.request.urlopen(request, timeout=35) as response:
                self.original = json.load(response)
            self.online_id = str(uuid.uuid4())
            self.http("server", "/sales", {"client_id": self.online_id, "cash_session_id": self.original["id"], "payment_method": "Espèces", "items": [{"product_id": self.product["id"], "quantity": 1}]}, self.admin)
        self.command("sync", wait=True)
        self.command("catalogue", images=False)
        self.ids, self.receipts = [], []

    def disconnect(self):
        self.stop("server")
        deadline = time.monotonic() + 25
        while self.command("sync", wait=True)["online"] and time.monotonic() < deadline:
            time.sleep(1)
        self.assertFalse(self.command("state")["online"])

    def sale(self, till):
        client_id = str(uuid.uuid4())
        receipt = self.command("sale", payload={"client_id": client_id, "cash_session_id": till, "payment_method": "Espèces", "items": [{"product_id": self.product["id"], "quantity": 1}]}, snapshot={"reference": "ORIGINAL", "total": 100})
        self.ids.append(client_id)
        self.receipts.append(receipt)
        return receipt

    def refused_sale(self, till, code, status=409):
        before = self.command("state")["pending"]
        with self.assertRaises(urllib.error.HTTPError) as failure:
            self.sale(till)
        self.assertEqual(failure.exception.code, status)
        body = json.load(failure.exception)
        self.assertEqual(body["code"], code)
        self.assertTrue(body["reason"])
        self.assertEqual(self.command("state")["pending"], before)
        return body

    def test_admin_same_device_sales_reconnect_replay_and_history(self):
        self.prepare()
        self.assertIsNone(self.command("state")["issue"])
        account = self.command("account")
        self.assertTrue(self.command("remember", path="/cash-sessions/current", data=self.original, access_token=account["access_token"])["cached"])
        print("PHASE1_01_ADMIN_SAME_DEVICE online_sale=True warning=None", flush=True)
        self.disconnect()
        local = self.command("request", method="GET", path="/cash-sessions/current")
        self.assertLess(local["id"], 0)
        self.assertEqual(local["opening_balance"], 170000)
        print("PHASE1_03_NETWORK_LOSS_AFTER_ONLINE_SALE adopted=True float=170000", flush=True)
        for _ in range(3):
            self.sale(self.original["id"])
        self.assertEqual(len(self.command("state")["pending"]), 4)
        print("PHASE1_05_CONSECUTIVE_OFFLINE_SALES count=3 durable=True", flush=True)
        self.start("server")
        for _ in range(3):
            state = self.command("sync", wait=True)
            self.assertEqual(state["pending"], [])
            self.assertFalse(state["locked"])
        print("PHASE1_04_OFFLINE_RECONNECT pending=0 same_till=True", flush=True)
        self.assertEqual(self.command("request", method="GET", path="/cash-sessions/current")["id"], local["id"])
        self.assertEqual(self.command("request", method="GET", path="/cash-sessions/current")["total_sales"], 400)
        print("PHASE1_09_REPEATED_RECONNECTS count=3 stable_local_id=True", flush=True)
        with sqlite3.connect(self.root / "server" / "business.sqlite3") as db:
            self.assertEqual(db.execute("SELECT id,opening_balance FROM cash_sessions").fetchall(), [(self.original["id"], 170000)])
            self.assertEqual(db.execute("SELECT COUNT(*),COUNT(DISTINCT client_id),SUM(total) FROM sales").fetchone(), (4, 4, 400))
            self.assertEqual({row[0] for row in db.execute("SELECT client_id FROM sales")}, {self.online_id, *self.ids})
            self.assertEqual(db.execute("SELECT quantity FROM products WHERE id=?", (self.product["id"],)).fetchone()[0], 16)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM offline_events WHERE state='applied'").fetchone()[0], 4)
            for client_id, receipt in zip(self.ids, self.receipts):
                row = db.execute("SELECT envelope FROM offline_events WHERE id=?", (client_id,)).fetchone()
                snapshot = json.loads(row[0])["event"]["payload"]["snapshot"]
                self.assertEqual(snapshot["reference"], receipt["reference"])
                self.assertEqual(snapshot["total"], receipt["total"])
        print("PHASE1_10_HISTORY float=170000 server_sales=4 unique_ids=4 receipts_preserved=True duplicates=0", flush=True)

    def test_admin_other_device_never_enqueues_doomed_opening(self):
        self.prepare(owner="PC-SERVEUR")
        issue = self.command("state")["issue"]
        self.assertEqual(issue["code"], "till_other_workstation")
        self.assertIn("PC-SERVEUR", issue["reason"])
        self.assertEqual(self.command("state")["pending"], [])
        print("PHASE1_02_ADMIN_OTHER_DEVICE online_sale=True code=till_other_workstation original=PC-SERVEUR", flush=True)
        self.disconnect()
        current = self.command("request", method="GET", path="/cash-sessions/current")
        self.assertEqual(current["id"], self.original["id"])
        refusal = self.refused_sale(current["id"], "till_other_workstation")
        self.assertIn("PC-SERVEUR", refusal["detail"])
        with self.assertRaises(urllib.error.HTTPError):
            self.command("request", method="POST", path="/cash-sessions/open", data={"opening_balance": 170000})
        self.assertEqual(self.command("state")["pending"], [])
        self.start("server")
        self.command("sync", wait=True)
        with sqlite3.connect(self.root / "server" / "business.sqlite3") as db:
            self.assertEqual(db.execute("SELECT workstation,opening_balance FROM cash_sessions").fetchall(), [("PC-SERVEUR", 170000)])
            self.assertEqual(db.execute("SELECT COUNT(*) FROM sales").fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM offline_events").fetchone()[0], 0)
        print("PHASE1_07_OTHER_TILL_OFFLINE clear_refusal=True provisional_events=0 queue=0 original_history_untouched=True", flush=True)

    def test_provisional_opening_then_reconnection(self):
        self.prepare(provisional=True)
        self.disconnect()
        local = self.command("request", method="POST", path="/cash-sessions/open", data={"opening_balance": 170000})
        self.sale(local["id"])
        self.start("server")
        for _ in range(2):
            self.assertEqual(self.command("sync", wait=True)["pending"], [])
        with sqlite3.connect(self.root / "server" / "business.sqlite3") as db:
            self.assertEqual(db.execute("SELECT COUNT(*),opening_balance,workstation FROM cash_sessions").fetchone(), (1, 170000, self.device))
            self.assertEqual(db.execute("SELECT COUNT(*) FROM sales").fetchone()[0], 1)
        print("PHASE1_06_PROVISIONAL_OPEN_THEN_RECONNECT sessions=1 sales=1 float=170000 no_reopen=True", flush=True)

    def test_real_revocation_keeps_security_lock_and_originals(self):
        self.prepare()
        self.disconnect()
        self.sale(self.original["id"])
        with sqlite3.connect(self.root / "server" / "business.sqlite3") as db:
            db.execute("UPDATE company_settings SET offline_enabled=0")
        self.start("server")
        state = self.command("sync", wait=True)
        self.assertTrue(state["locked"])
        self.assertEqual(state["issue"]["code"], "offline_authorization_revoked")
        self.assertEqual(len(state["pending"]), 2)
        self.refused_sale(self.original["id"], "offline_authorization_revoked", 401)
        with sqlite3.connect(self.root / "server" / "business.sqlite3") as db:
            results = [json.loads(row[0]) for row in db.execute("SELECT result FROM offline_events")]
            self.assertTrue(all(row["code"] == "offline_authorization_revoked" for row in results))
            self.assertEqual(db.execute("SELECT COUNT(*) FROM sales").fetchone()[0], 1)
        print("PHASE1_08_REAL_REVOCATION locked=True pending_preserved=2 server_original_sales=1", flush=True)

    def test_existing_reconciliation_conflict_does_not_block_more_sales(self):
        self.prepare()
        self.disconnect()
        self.sale(self.original["id"])
        self.start("server")
        with sqlite3.connect(self.root / "server" / "business.sqlite3") as db:
            db.execute("UPDATE products SET quantity=0 WHERE id=?", (self.product["id"],))
        state = self.command("sync", wait=True)
        self.assertTrue(any(row["code"] == "sync_conflict" for row in state["pending"]))
        self.assertFalse(state["locked"])
        self.assertTrue(state["journal_session"])
        self.sale(self.original["id"])
        print("PHASE1_CONFLICT_CONTINUES new_local_sale=True originals_conserved=True", flush=True)

    def test_legacy_ip_reassigned_to_same_cashier_is_never_offline_proof(self):
        self.prepare(owner="127.0.0.1")
        self.assertEqual(self.command("state")["issue"]["code"], "till_workstation_unverified")
        self.disconnect()
        self.refused_sale(self.original["id"], "till_workstation_unverified")
        self.assertEqual(self.command("state")["pending"], [])
        self.start("server")
        with sqlite3.connect(self.root / "server" / "business.sqlite3") as db:
            self.assertEqual(db.execute("SELECT workstation FROM cash_sessions").fetchone()[0], "127.0.0.1")
            self.assertEqual(db.execute("SELECT COUNT(*) FROM sales").fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM offline_events").fetchone()[0], 0)
        print("REVIEW_SEC_IP_REUSE online_sale=True offline_refused=True provisional_events=0 original_till_preserved=True", flush=True)

    def test_legacy_ip_never_attaches_preexisting_signed_transactions(self):
        self.prepare()
        self.disconnect()
        self.sale(self.original["id"])
        with sqlite3.connect(self.root / "server" / "business.sqlite3") as db:
            db.execute("UPDATE cash_sessions SET workstation='127.0.0.1' WHERE id=?", (self.original["id"],))
        self.start("server")
        state = self.command("sync", wait=True)
        self.assertEqual(len(state["pending"]), 2)
        self.assertTrue(any(row["code"] == "till_workstation_unverified" for row in state["pending"]))
        with sqlite3.connect(self.root / "server" / "business.sqlite3") as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM sales").fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM offline_sessions").fetchone()[0], 0)
        print("REVIEW_SEC_REPLAY refused=True pending_originals=2 attached_sales=0", flush=True)

    def test_existing_journal_never_bypasses_known_foreign_till_refusal(self):
        self.prepare()
        self.disconnect()
        local = self.command("request", method="GET", path="/cash-sessions/current")
        self.sale(local["id"])
        with sqlite3.connect(self.root / "server" / "business.sqlite3") as db:
            db.execute("UPDATE cash_sessions SET workstation='PC-SERVEUR' WHERE id=?", (self.original["id"],))
        self.start("server")
        state = self.command("sync", wait=True)
        self.assertFalse(state["locked"])
        self.assertEqual(state["issue"]["code"], "till_other_workstation")
        self.assertEqual(len(state["pending"]), 2)
        self.refused_sale(local["id"], "till_other_workstation")
        print("PHASE1_EXISTING_FOREIGN_JOURNAL new_sale_refused=True originals_preserved=True locked=False", flush=True)

    def test_server_reopened_on_other_workstation_takes_precedence_over_old_journal(self):
        self.prepare()
        self.disconnect()
        local = self.command("request", method="GET", path="/cash-sessions/current")
        self.sale(local["id"])
        pending = {row["id"] for row in self.command("state")["pending"]}
        self.start("server")
        self.http("server", "/cash-sessions/close", {"cash_session_id": self.original["id"], "closing_balance": 170100}, self.admin)
        request = urllib.request.Request(self.server + "/api/cash-sessions/open", data=json.dumps({"opening_balance": 190000}).encode(), headers={"Content-Type": "application/json", "Authorization": "Bearer " + self.admin, "X-Workstation-Name": "PC-AUTRE"})
        with urllib.request.urlopen(request, timeout=35) as response:
            replacement = json.load(response)
        for _ in range(2):
            state = self.command("sync", wait=True)
            self.assertTrue(state["online"])
            self.assertFalse(state["journal_session"], "An old journal must not hijack the confirmed current server till")
            self.assertEqual({row["id"] for row in state["pending"]}, pending)
            self.assertEqual(self.command("request", method="GET", path="/cash-sessions/current")["id"], replacement["id"])
        self.http("server", "/sales", {"client_id": str(uuid.uuid4()), "cash_session_id": replacement["id"], "payment_method": "Espèces", "items": [{"product_id": self.product["id"], "quantity": 1}]}, self.admin)
        self.stop("poste")
        self.start("poste")
        self.command("resume")
        self.assertFalse(self.command("state")["journal_session"])
        self.disconnect()
        self.refused_sale(replacement["id"], "till_other_workstation")
        with sqlite3.connect(self.root / "server" / "business.sqlite3") as db:
            snapshot = json.loads(db.execute("SELECT envelope FROM offline_events WHERE id=?", (self.ids[0],)).fetchone()[0])["event"]["payload"]["snapshot"]
            self.assertEqual(snapshot, self.receipts[0])
            self.assertEqual(db.execute("SELECT COUNT(*) FROM sales WHERE cash_session_id=?", (replacement["id"],)).fetchone()[0], 1)
        print("REVIEW_SERVER_PRECEDENCE online_checkout=True repeated_refresh=True cold_restart=True pending_originals=2 offline_refused=True", flush=True)

    def test_confirmed_closed_server_till_does_not_resurrect_local_current(self):
        self.prepare()
        self.disconnect()
        self.sale(self.original["id"])
        self.start("server")
        self.http("server", "/cash-sessions/close", {"cash_session_id": self.original["id"], "closing_balance": 170100}, self.admin)
        state = self.command("sync", wait=True)
        self.assertFalse(state["journal_session"])
        self.assertEqual(len(state["pending"]), 2)
        self.assertIsNone(self.command("request", method="GET", path="/cash-sessions/current"))
        self.disconnect()
        self.assertIsNone(self.command("request", method="GET", path="/cash-sessions/current"))
        print("REVIEW_SERVER_CLOSED current=None old_events_preserved=2 no_resurrection=True", flush=True)

    def test_superseded_provisional_reuses_its_confirmed_mapping_on_next_outage(self):
        self.prepare(provisional=True)
        self.disconnect()
        original = self.command("request", method="POST", path="/cash-sessions/open", data={"opening_balance": 170000})
        self.sale(original["id"])
        self.start("server")
        request = urllib.request.Request(self.server + "/api/cash-sessions/open", data=json.dumps({"opening_balance": 190000}).encode(), headers={"Content-Type": "application/json", "Authorization": "Bearer " + self.admin, "X-Workstation-Name": "PC-AUTRE"})
        with urllib.request.urlopen(request, timeout=35) as response:
            foreign = json.load(response)
        self.assertFalse(self.command("sync", wait=True)["journal_session"])
        self.http("server", "/cash-sessions/close", {"cash_session_id": foreign["id"], "closing_balance": 190000}, self.admin)
        for _ in range(2):
            self.assertEqual(self.command("sync", wait=True)["pending"], [])
        self.disconnect()
        resumed = self.command("request", method="GET", path="/cash-sessions/current")
        self.sale(resumed["id"])
        self.start("server")
        state = self.command("sync", wait=True)
        print("MAPPING_REUSE_PROBE " + json.dumps({"original_id": original["id"], "resumed_id": resumed["id"], "pending": len(state["pending"])}), flush=True)
        self.assertEqual(resumed["id"], original["id"])
        self.assertEqual(state["pending"], [])
        with sqlite3.connect(self.root / "server" / "business.sqlite3") as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM offline_sessions").fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT COUNT(*),COUNT(DISTINCT client_id),SUM(total) FROM sales").fetchone(), (2, 2, 200))
            self.assertEqual(db.execute("SELECT COUNT(*) FROM offline_events WHERE kind='open'").fetchone()[0], 1)
        print("REVIEW_MAPPING_REUSE same_journal=True openings=1 sales=2 pending=0", flush=True)

    def test_synced_offline_closure_remains_today_on_next_outage(self):
        self.prepare()
        self.disconnect()
        self.sale(self.original["id"])
        closed = self.command("request", method="POST", path="/cash-sessions/close", data={"cash_session_id": self.original["id"], "closing_balance": 170200, "note": "Clôture hors ligne"})
        self.start("server")
        for _ in range(2):
            self.assertEqual(self.command("sync", wait=True)["pending"], [])
        self.disconnect()
        self.assertIsNone(self.command("request", method="GET", path="/cash-sessions/current"))
        today = self.command("request", method="GET", path="/cash-sessions/today")
        print("CLOSED_TODAY_PROBE " + json.dumps({"today": today and {"id": today["id"], "closed_at": today["closed_at"]}}), flush=True)
        self.assertIsNotNone(today)
        self.assertEqual(today["id"], closed["id"])
        self.assertEqual(today["closed_at"], closed["closed_at"])
        self.assertEqual(today["closing_balance"], 170200)
        self.assertEqual(self.command("state")["pending"], [])
        print("REVIEW_CLOSED_TODAY current=None today_closed=True reopening_prompt=False pending=0", flush=True)

    def test_replacement_resources_never_come_from_superseded_journal(self):
        self.prepare()
        self.disconnect()
        local = self.command("request", method="GET", path="/cash-sessions/current")
        self.command("request", method="POST", path="/cash-sessions/movements", data={"type": "in", "amount": 37, "reason": "ORIGINAL-MOVEMENT"})
        self.start("server")
        self.http("server", "/cash-sessions/close", {"cash_session_id": self.original["id"], "closing_balance": 170100}, self.admin)
        request = urllib.request.Request(self.server + "/api/cash-sessions/open", data=json.dumps({"opening_balance": 190000}).encode(), headers={"Content-Type": "application/json", "Authorization": "Bearer " + self.admin, "X-Workstation-Name": "PC-AUTRE"})
        with urllib.request.urlopen(request, timeout=35) as response:
            replacement = json.load(response)
        self.http("server", "/cash-sessions/movements", {"type": "in", "amount": 91, "reason": "REPLACEMENT-MOVEMENT"}, self.admin)
        self.command("sync", wait=True)
        for suffix in ("movements", "z"):
            path = f"/cash-sessions/{replacement['id']}/{suffix}"
            data = self.http("server", path, token=self.admin)
            self.assertTrue(self.command("remember", path=path, data=data, access_token=self.command("account")["access_token"])["cached"])
        self.disconnect()
        pending = self.command("state")["pending"]
        self.assertEqual(self.command("request", method="GET", path="/cash-sessions/today")["id"], replacement["id"])
        movements = self.command("request", method="GET", path=f"/cash-sessions/{replacement['id']}/movements")
        report = self.command("request", method="GET", path=f"/cash-sessions/{replacement['id']}/z")
        print("RESOURCE_ID_PROBE " + json.dumps({"requested": replacement["id"], "reasons": [row["reason"] for row in movements], "z_session": report.get("session_id", report.get("id"))}), flush=True)
        self.assertEqual([row["reason"] for row in movements], ["REPLACEMENT-MOVEMENT"])
        self.assertEqual(report["session_id"], replacement["id"])
        old = self.command("request", method="GET", path=f"/cash-sessions/{local['id']}/movements")
        self.assertEqual([row["reason"] for row in old], ["ORIGINAL-MOVEMENT"])
        for suffix in ("movements", "z"):
            with self.assertRaises(urllib.error.HTTPError) as failure:
                self.command("request", method="GET", path=f"/cash-sessions/999999/{suffix}")
            self.assertEqual(failure.exception.code, 503)
        self.assertEqual(self.command("state")["pending"], pending)
        print("REVIEW_RESOURCE_ID replacement_correct=True old_explicit_read=True unknown_unavailable=True originals_preserved=True", flush=True)

    def test_legacy_empty_workstation_is_explicitly_unverified(self):
        self.prepare()
        with sqlite3.connect(self.root / "server" / "business.sqlite3") as db:
            db.execute("UPDATE cash_sessions SET workstation=NULL")
        self.command("sync", wait=True)
        self.assertEqual(self.command("state")["issue"]["code"], "till_workstation_unverified")
        self.disconnect()
        self.refused_sale(self.original["id"], "till_workstation_unverified")
        self.assertEqual(self.command("state")["pending"], [])
        print("PHASE1_LEGACY_EMPTY explicit_unverified=True provisional_events=0", flush=True)


class TillOwnershipPolicyTests(unittest.TestCase):
    def test_resources_bind_local_archived_and_cached_ids_and_keep_permissions(self):
        from app.offline_broker import BrokerError, OfflineBroker

        broker = OfflineBroker.__new__(OfflineBroker)
        broker.identity = {"scope": "shop", "user_id": 1}
        broker.store = Mock()
        broker.store.connection.return_value = nullcontext(None)
        rights = {"caisse", "soldes_consulter", "caisse_z"}
        broker._auth = Mock(return_value=({}, {"sub": "1"}, rights))
        broker._local_session = Mock(side_effect=AssertionError("Resource reads must not adopt a till"))
        broker._detail = lambda db, session, claims, rights, **kwargs: {"id": session["id"], "movements": [{"reason": session["uuid"]}]}
        key = "session:shop:1"
        values = {
            key: {"uuid": "new", "id": -20, "server_session_id": 20},
            "sessions:" + key: ["old", "new"],
            "session-archive:" + key + ":old": {"uuid": "old", "id": -10, "baseline": {"id": 10}, "superseded": True},
            "cache:" + key + ":/cash-sessions/30/movements": [{"session_id": 30, "amount": 91}],
            "cache:" + key + ":/cash-sessions/31/movements": [],
            "cache:" + key + ":/cash-sessions/30/z": {"session_id": 30},
            "cache:" + key + ":/cash-sessions/current": {"id": 30, "opened_by": {"id": 1}},
            "cache:" + key + ":/cash-sessions/today": {"id": 31, "opened_by": {"id": 1}},
        }
        broker.store.get.side_effect = lambda db, name, default=None: values.get(name, default)
        for session_id, expected in ((-20, "new"), (20, "new"), (-10, "old"), (10, "old")):
            self.assertEqual(broker.request("GET", f"/cash-sessions/{session_id}/movements"), [{"reason": expected}])
        self.assertEqual(broker.request("GET", "/cash-sessions/31/movements"), [])
        with self.assertRaises(BrokerError) as missing:
            broker.request("GET", "/cash-sessions/999/movements")
        self.assertEqual(missing.exception.status, 503)
        rights.remove("soldes_consulter")
        self.assertIsNone(broker.request("GET", "/cash-sessions/30/movements")[0]["amount"])
        with self.assertRaises(BrokerError) as forbidden:
            broker.request("GET", "/cash-sessions/30/z")
        self.assertEqual(forbidden.exception.status, 403)
        rights.add("soldes_consulter")
        self.assertEqual(broker.request("GET", "/cash-sessions/30/movements")[0]["amount"], 91)
        self.assertEqual(broker.request("GET", "/cash-sessions/30/z")["session_id"], 30)
        values["cache:" + key + ":/cash-sessions/current"]["opened_by"]["id"] = 2
        with self.assertRaises(BrokerError) as other:
            broker.request("GET", "/cash-sessions/30/movements")
        self.assertEqual(other.exception.status, 403)
        rights.add("clotures_consulter")
        self.assertEqual(broker.request("GET", "/cash-sessions/30/movements")[0]["amount"], 91)

    def test_previous_ip_attestation_cannot_authorize_a_reassigned_ip(self):
        from app.offline_broker import OfflineBroker

        broker = OfflineBroker.__new__(OfflineBroker)
        broker.identity = {"scope": "shop", "user_id": 1}
        broker.store = Mock()
        values = {
            "cache:session:shop:1:/cash-sessions/current": {"id": 7, "workstation": "192.168.1.20"},
            "device": {"id": "new-device"},
            "till-access:session:shop:1": {"allowed": True, "session_id": 7, "workstation": "192.168.1.20", "device_id": "new-device"},
        }
        broker.store.get.side_effect = lambda db, key, default=None: values.get(key, default)
        self.assertEqual(broker._till_issue(None)["code"], "till_workstation_unverified")

    def test_exact_device_and_legacy_ip_proof_never_rely_on_user_equality(self):
        from app.till_ownership import till_access

        db = Mock()
        db.get.return_value = None
        device = SimpleNamespace(id="device", workstation_ip="192.168.1.20")
        session = SimpleNamespace(id=7, workstation="device")
        self.assertTrue(till_access(db, session, device)["allowed"])
        session.workstation = "other-device"
        self.assertEqual(till_access(db, session, device)["code"], "till_other_workstation")
        self.assertIsNone(till_access(db, None, device))
        session.workstation = "192.168.1.20"
        db.query.return_value.filter_by.return_value.count.return_value = 1
        device.workstation_ip = ""
        self.assertFalse(till_access(db, session, device)["allowed"])
        device.workstation_ip = "192.168.1.21"
        self.assertFalse(till_access(db, session, device)["allowed"])
        device.workstation_ip = "192.168.1.20"
        self.assertFalse(till_access(db, session, device)["allowed"])
        db.query.return_value.filter_by.return_value.count.return_value = 2
        ambiguous = till_access(db, session, device)
        self.assertFalse(ambiguous["allowed"])
        self.assertEqual(ambiguous["code"], "till_workstation_unverified")
        session.workstation = None
        self.assertFalse(till_access(db, session, device)["allowed"])
        print("PHASE1_POLICY empty_or_ip_refused=True same_uuid_allowed=True no_ip_equivalence=True", flush=True)

    def test_registered_original_workstation_name_is_used_without_changing_identity(self):
        from app.till_ownership import till_access

        db = Mock()
        db.get.return_value = SimpleNamespace(workstation_ip="192.168.1.2")
        db.query.return_value.filter_by.return_value.first.return_value = SimpleNamespace(name="PC principal", hostname="SERVEUR")
        session = SimpleNamespace(id=7, workstation=str(uuid.uuid4()))
        access = till_access(db, session, SimpleNamespace(id="another-device"))
        self.assertEqual(access["workstation"], session.workstation)
        self.assertFalse(access["allowed"])
        self.assertIn("PC principal", access["reason"])
