import json
import sqlite3
import subprocess
import tempfile
import time
import unittest
import urllib.error
import urllib.request
import uuid
from unittest.mock import patch

from app.offline_broker import BrokerError, OfflineBroker
import test_offline_workstation as workstation


class ServerOnlyGateTests(unittest.TestCase):
    def test_closure_counts_only_signed_pending_events_for_the_requested_till(self):
        with tempfile.TemporaryDirectory() as root:
            broker = OfflineBroker(root)
            broker.bootstrap()
            broker.identity = {"scope": "shop", "user_id": 1, "server": "http://server"}
            with broker.store.connection() as db:
                broker.store.append(db, "shop", 1, "current", "open", {"source_session_id": 42}, "grant", "open-current")
                broker.store.append(db, "shop", 1, "current", "sale", {}, "grant", "sale-current")
                broker.store.append(db, "shop", 2, "other-user", "open", {"source_session_id": 43}, "grant", "other-user")
                broker.store.append(db, "other-shop", 1, "other-shop", "open", {"source_session_id": 42}, "grant", "other-shop")
                broker.store.put(db, "legacy-index", ["legacy"])
                broker.store.put(db, "legacy", {"scope": "http://server:1", "payload": {"cash_session_id": 42}})
            self.assertEqual(broker.closure_check(42), {"pending": 2})
            self.assertEqual(broker.closure_check(43), {"pending": 1})
            self.assertEqual(broker.closure_check(44), {"pending": 0})
            with broker.store.connection() as db:
                db.execute("UPDATE events SET state='applied' WHERE id IN ('open-current','sale-current')")
            self.assertEqual(broker.closure_check(42), {"pending": 0})

    def test_writes_and_till_scan_reads_never_reach_the_journal(self):
        with tempfile.TemporaryDirectory() as root:
            broker = OfflineBroker(root)
            with patch.object(broker, "_auth", return_value=({}, {}, {"vente_nouvelle", "caisse"})), patch.object(broker.store, "append") as append, patch.object(broker, "_local_session") as adopt:
                operations = [lambda: broker.sale({}, {}), lambda: broker._open(None, {}, {})]
                for method, path in [("GET", "/products/by-code/SCAN"), ("GET", "/cash-sessions/current"), ("GET", "/cash-sessions/today"), ("POST", "/cash-sessions/open"), ("POST", "/cash-sessions/close"), ("POST", "/cash-sessions/movements"), ("POST", "/accounting/expenses")]:
                    operations.append(lambda method=method, path=path: broker.request(method, path, {}))
                for operation in operations:
                    with self.assertRaises(BrokerError) as error:
                        operation()
                    self.assertEqual(error.exception.status, 503)
                    self.assertEqual(error.exception.code, "local_server_unavailable")
                append.assert_not_called()
                adopt.assert_not_called()

    def test_local_grant_expiry_is_not_reported_as_a_server_revocation(self):
        with tempfile.TemporaryDirectory() as root:
            broker = OfflineBroker(root)
            with patch.object(broker, "_auth", side_effect=BrokerError(403, "revoked")):
                with self.assertRaises(BrokerError) as error:
                    broker.sale({}, {})
                self.assertEqual(error.exception.status, 503)
                self.assertFalse(broker.network_revoked)

    def test_online_login_does_not_request_or_unlock_an_offline_grant(self):
        with tempfile.TemporaryDirectory() as root:
            broker = OfflineBroker(root)
            with patch.object(broker, "_remote", side_effect=[{"access_token": "token"}, {"id": 1}, {"allowed": []}]) as remote, patch.object(broker, "_unlock") as unlock:
                result = broker.login("http://lan", "admin", "password")
                self.assertFalse(result["offline_ready"])
                self.assertNotIn("warning", result)
                self.assertIsNone(broker.identity)
                self.assertTrue(broker.online)
                self.assertEqual(remote.call_args_list[0].args[2], {"email": "admin", "password": "password"})
                unlock.assert_not_called()
            with patch.object(broker, "_remote", side_effect=ConnectionError("network")), patch.object(broker, "_unlock") as unlock:
                with self.assertRaises(ConnectionError):
                    broker.login("http://lan", "admin", "password")
                unlock.assert_not_called()
            self.assertIsNone(broker.resume())

    def test_only_remote_401_403_revoke_and_network_logs_strip_secrets(self):
        with tempfile.TemporaryDirectory() as root:
            broker = OfflineBroker(root)
            for error in (ConnectionError("timeout"), BrokerError(503, "unavailable"), BrokerError(401, "disabled"), BrokerError(403, "disabled")):
                with patch.object(broker, "_remote", side_effect=error):
                    with self.assertRaises(type(error)):
                        broker.connect("http://lan", "token")
                self.assertEqual(broker.network_revoked, isinstance(error, BrokerError) and error.status in {401, 403})
            with self.assertLogs("app.offline_broker", level="WARNING") as logs:
                broker.network_event("disconnect", "http://user:secret@lan:8000/api/auth/me?token=secret", "HTTP", 403, 82)
            self.assertIn("target=http://lan:8000/api/auth/me", logs.output[0])
            self.assertNotIn("secret", logs.output[0])


class ServerOnlyWorkstationTests(unittest.TestCase):
    setUp = workstation.WorkstationRestartTests.setUp
    shutdown = workstation.WorkstationRestartTests.shutdown
    stop = workstation.WorkstationRestartTests.stop
    http = workstation.WorkstationRestartTests.http
    command = workstation.WorkstationRestartTests.command

    def start(self, role, legacy=False):
        if role != "poste":
            launch = subprocess.Popen
            def delayed_server(args, **kwargs):
                script = "from app.main import app\nimport asyncio,json,pathlib\n"
                script += "delay_file=pathlib.Path(" + repr(str(self.root / "server" / "delay.json")) + ")\n"
                script += "@app.middleware('http')\nasync def delayed(request, call_next):\n    config=json.loads(delay_file.read_text()) if delay_file.exists() else {}\n    await asyncio.sleep(config.get(request.url.path, 0))\n    return await call_next(request)\n"
                script += "import uvicorn; uvicorn.run(app,host='127.0.0.1',port=" + str(self.ports[role]) + ",log_level='warning')"
                return launch([args[0], "-c", script], **kwargs)
            with patch("subprocess.Popen", side_effect=delayed_server):
                return workstation.WorkstationRestartTests.start(self, role)
        launch = subprocess.Popen

        def legacy_launch(args, **kwargs):
            script = "import app.offline_broker as broker; broker.OFFLINE_OPERATIONS_ENABLED=" + str(legacy) + "; "
            script += "import urllib.parse; original=broker.OfflineBroker._remote\n"
            script += "def lan_only(self, server, *args, **kwargs):\n    if urllib.parse.urlparse(server).hostname not in {'127.0.0.1','localhost'}: raise ConnectionError('Internet disabled in test')\n    return original(self, server, *args, **kwargs)\n"
            script += "broker.OfflineBroker._remote=lan_only\nimport uvicorn; uvicorn.run('app.main:app',host='127.0.0.1',port=" + str(self.ports[role]) + ",log_level='warning')"
            return launch([args[0], "-c", script], **kwargs)

        with patch("subprocess.Popen", side_effect=legacy_launch):
            return workstation.WorkstationRestartTests.start(self, role)

    def await_state(self, predicate):
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            state = self.command("state")
            if predicate(state):
                return state
            time.sleep(0.2)
        self.fail("Le worker ne reprend pas automatiquement : " + str(state))

    def test_lan_outage_recovery_server_idempotence_and_existing_journal_sync(self):
        self.start("server")
        self.start("poste")
        server = f"http://127.0.0.1:{self.ports['server']}"
        token = self.http("server", "/auth/login", {"email": "admin", "password": "admin123"})["access_token"]
        fingerprint = self.http("server", "/offline/identity", token=token)["fingerprint"]
        self.command("login", server=server, email="admin", password="admin123", trusted_fingerprint=fingerprint)
        device = self.http("poste", "/local-offline/bootstrap", {})["device_id"]
        product = self.http("server", "/products", {"name": "LAN only", "sku": "LAN-ONLY", "quantity": 20, "sale_price": 100}, token)
        request = urllib.request.Request(server + "/api/cash-sessions/open", data=json.dumps({"opening_balance": 170000}).encode(), headers={"Authorization": "Bearer " + token, "Content-Type": "application/json", "X-Workstation-Name": device})
        with urllib.request.urlopen(request, timeout=35) as response:
            till = json.load(response)
        payload = {"client_id": str(uuid.uuid4()), "cash_session_id": till["id"], "payment_method": "Espèces", "items": [{"product_id": product["id"], "quantity": 1}]}
        original = self.http("server", "/sales", payload, token)
        replay = self.http("server", "/sales", payload, token)
        self.assertEqual(original["id"], replay["id"])
        self.assertTrue(self.command("sync", wait=True)["online"])
        self.assertEqual(self.command("state")["pending"], [])
        print("SERVER_ONLY_LAN_OK internet_transport_blocked=True connected=True sale=True same_client_id_replay_once=True", flush=True)

        delay_file = self.root / "server" / "delay.json"
        for seconds in (3, 8, 10):
            delay_file.write_text(json.dumps({"/api/health": seconds, "/api/auth/me": seconds}))
            started = time.monotonic()
            state = self.command("sync", wait=True)
            self.assertTrue(state["online"])
            self.assertFalse(state["revoked"])
            print("SERVER_ONLY_SLOW_OK seconds=" + str(seconds) + " elapsed=" + str(round(time.monotonic() - started, 2)) + " connected=True revoked=False", flush=True)
        delay_file.unlink()

        self.stop("server")
        self.await_state(lambda state: state.get("network_outage"))
        self.assertFalse(self.command("state")["revoked"])
        for action, params in [("sale", {"payload": payload, "snapshot": {}}), ("request", {"method": "POST", "path": "/cash-sessions/open", "data": {"opening_balance": 0}}), ("request", {"method": "GET", "path": "/products/by-code/LAN-ONLY"})]:
            with self.assertRaises(urllib.error.HTTPError) as error:
                self.command(action, **params)
            self.assertEqual(error.exception.code, 503)
            self.assertEqual(json.load(error.exception)["code"], "local_server_unavailable")
        self.assertEqual(self.command("state")["pending"], [])
        with self.assertRaises(urllib.error.HTTPError) as unavailable_login:
            self.command("login", server=server, email="admin", password="admin123")
        self.assertEqual(unavailable_login.exception.code, 503)
        self.assertNotIn("journal", json.load(unavailable_login.exception)["detail"].lower())
        self.start("server")
        self.await_state(lambda state: state["online"])
        self.assertEqual(self.http("server", "/cash-sessions/current", token=token)["id"], till["id"])
        self.http("server", "/sales", {**payload, "client_id": str(uuid.uuid4())}, token)
        print("SERVER_ONLY_OUTAGE_OK local_events=0 auto_reconnected=True same_till=True new_sale=True", flush=True)

        self.stop("poste")
        self.start("poste", legacy=True)
        self.command("login", server=server, email="admin", password="admin123", trusted_fingerprint=fingerprint)
        self.command("catalogue", images=False)
        self.stop("server")
        current = self.command("request", method="GET", path="/cash-sessions/current")
        legacy_id = str(uuid.uuid4())
        self.command("sale", payload={**payload, "cash_session_id": current["id"], "client_id": legacy_id}, snapshot={"reference": "LEGACY", "total": 100})
        before = self.command("state")["pending"]
        self.assertEqual(len(before), 2)
        self.stop("poste")
        self.start("poste")
        self.command("resume")
        self.assertEqual([row["id"] for row in self.command("state")["pending"]], [row["id"] for row in before])
        self.assertEqual(self.command("closure_check", cash_session_id=till["id"]), {"pending": 2})
        self.assertEqual(self.command("closure_check", cash_session_id=till["id"] + 1000), {"pending": 0})
        self.start("server")
        self.await_state(lambda state: not state["pending"])
        self.command("sync", wait=True)
        self.assertEqual(self.command("state")["pending"], [])
        self.assertEqual(self.command("closure_check", cash_session_id=till["id"]), {"pending": 0})
        with sqlite3.connect(self.root / "server" / "business.sqlite3") as db:
            self.assertEqual(db.execute("SELECT count(*) FROM sales WHERE client_id=?", (legacy_id,)).fetchone()[0], 1)
        self.assertEqual(self.http("server", "/cash-sessions/current", token=token)["id"], till["id"])
        print("SERVER_ONLY_LEGACY_OK pending_before=2 pending_after=0 legacy_sale_once=True original_till=True", flush=True)

        seller = self.http("server", "/users", {"email": "online-only@test.invalid", "name": "Online", "password": "online-only-password", "role": "vendeur"}, token)
        account = self.command("login", server=server, email=seller["email"], password="online-only-password")
        self.assertFalse(account["offline_ready"])
        self.assertNotIn("fingerprint", account)
        self.assertTrue(self.command("sync", wait=True)["online"])
        self.http("server", "/users/" + str(seller["id"]), {"is_active": False}, token, method="PUT")
        self.assertTrue(self.command("sync", wait=True)["revoked"])
        print("SERVER_ONLY_DISABLED_OK immediate_server_denial=True offline_preparation=False", flush=True)


if __name__ == "__main__":
    unittest.main()
