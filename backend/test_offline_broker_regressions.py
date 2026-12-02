import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import quote

from app.offline_broker import BrokerError, OfflineBroker


@unittest.skipUnless(sys.platform == "win32", "Journal Windows / DPAPI")
class OfflineBrokerRegressionTests(unittest.TestCase):
    def setUp(self):
        enabled = patch("app.offline_broker.OFFLINE_OPERATIONS_ENABLED", True)
        enabled.start()
        self.addCleanup(enabled.stop)

    def test_online_till_requires_a_current_reconciled_mapping_without_pending_events(self):
        with tempfile.TemporaryDirectory() as root:
            broker = OfflineBroker(root)
            device = broker.bootstrap()["device_id"]
            broker.identity = {"scope": "shop", "server": "http://server", "user_id": 1}
            broker.online = broker.server_reachable = True
            session = {"id": -17, "uuid": "journal", "server_session_id": 42}
            source = {"id": 42, "workstation": device}
            with broker.store.connection() as db:
                broker.store.put(db, "servers", ["http://server"])
                broker.store.put(db, "server:http://server", {"shop_id": "shop"})
                broker.store.put(db, "session:shop:1", session)
                broker.store.put(db, "cache:session:shop:1:/cash-sessions/current", source)
            with patch.object(broker, "_auth", return_value=({}, {}, {"vente_nouvelle", "caisse"})):
                self.assertEqual(broker.state()["online_till"], {"local_id": -17, "server_id": 42})
                self.assertTrue(broker.state()["journal_session"])
                for local, current in [({"server_session_id": None}, {}), ({"superseded": True}, {}), ({"closed_at": "2026-01-01"}, {}), ({}, {"id": 43}), ({}, {"closed_at": "2026-01-01"}), ({}, {"workstation": "OTHER"})]:
                    with self.subTest(local=local, current=current), broker.store.connection() as db:
                        broker.store.put(db, "session:shop:1", {**session, **local})
                        broker.store.put(db, "cache:session:shop:1:/cash-sessions/current", {**source, **current})
                    self.assertIsNone(broker.state()["online_till"])
                with broker.store.connection() as db:
                    broker.store.put(db, "session:shop:1", session)
                    broker.store.put(db, "cache:session:shop:1:/cash-sessions/current", source)
                for attribute in ("online", "server_reachable", "checking"):
                    previous = getattr(broker, attribute)
                    setattr(broker, attribute, not previous)
                    self.assertIsNone(broker.state()["online_till"])
                    setattr(broker, attribute, previous)
                with broker.store.connection() as db:
                    broker.store.append(db, "shop", 1, "journal", "sale", {"snapshot": {"reference": "PENDING"}}, "grant")
                self.assertIsNone(broker.state()["online_till"])
                self.assertTrue(broker.state()["pending"])

    def test_local_credit_requires_server_without_opening_a_till(self):
        with tempfile.TemporaryDirectory() as root:
            broker = OfflineBroker(root)
            with patch.object(broker, "_auth", return_value=({}, {}, {"vente_nouvelle"})), patch.object(broker, "_local_session") as adopt:
                for payload in ({"payment_method": "Crédit"}, {"payment_method": "Mixte", "payments": [{"method": "Crédit", "amount": 100}]}):
                    with self.assertRaises(BrokerError) as denied:
                        broker.sale(payload, {})
                    self.assertEqual(denied.exception.status, 409)
                    self.assertIn("plafond", str(denied.exception))
                adopt.assert_not_called()

    def test_scan_never_adopts_a_till_even_for_a_matching_code(self):
        with tempfile.TemporaryDirectory() as root:
            broker = OfflineBroker(root)
            broker.identity = {"scope": "shop", "server": "http://server", "user_id": 1}
            claims, rights = {"iss": "shop", "sub": "1"}, {"caisse", "vente_nouvelle"}
            with broker.store.connection() as db:
                broker.store.put(db, "active-catalogue:test", "catalogue:shop:1:True")
                broker.store.put(db, "catalogue:shop:1:True", {"payload": {"products": [{"id": 1, "name": "Article", "sku": "SCAN", "active": True, "packagings": []}]}, "at": 0})
            with patch.object(broker, "_auth", return_value=({}, claims, rights)), patch.object(broker, "_local_session", return_value={"id": -1}) as adopt, patch.object(broker, "_session_key", return_value="test"):
                self.assertEqual(broker.request("GET", "/products/by-code/SCAN")["id"], 1)
                with self.assertRaises(BrokerError) as absent:
                    broker.request("GET", "/products/by-code/ABSENT")
                self.assertEqual(absent.exception.status, 404)
                self.assertEqual(adopt.call_count, 2)
                self.assertTrue(all(not call.kwargs.get("adopt", False) for call in adopt.call_args_list))

    def test_legacy_catalogue_accented_text_is_not_a_code_conflict(self):
        with tempfile.TemporaryDirectory() as root:
            broker = OfflineBroker(root)
            broker.identity = {"scope": "shop", "server": "http://server", "user_id": 1}
            claims, rights = {"iss": "shop", "sub": "1"}, {"caisse", "vente_nouvelle"}
            product = {"id": 1, "name": "Café moulu", "sku": "CAFE-1", "qr_code": "ÉTÉ", "active": True,
                "barcodes": [{"id": 1, "code": "café", "active": False}], "packagings": []}
            with broker.store.connection() as db:
                broker.store.put(db, "active-catalogue:test", "catalogue:shop:1:False")
                broker.store.put(db, "catalogue:shop:1:False", {"payload": {"products": [product]}, "at": 0})
            with patch.object(broker, "_auth", return_value=({}, claims, rights)), patch.object(broker, "_local_session", return_value={"id": -1}), patch.object(broker, "_session_key", return_value="test"), patch.object(broker, "_remote") as remote:
                self.assertEqual(broker.request("GET", "/products/by-code/CAFE-1")["id"], product["id"])
                for query in ("CAFÉ MOULU", "café", "inconnu accentué"):
                    with self.assertRaises(BrokerError) as text:
                        broker.request("GET", "/products/by-code/" + quote(query, safe=""))
                    print(f"LEGACY_TEXT_LOOKUP_PROBE status={text.exception.status} expected=404")
                    self.assertEqual(text.exception.status, 404)
                for query in ("ÉTÉ", "été"):
                    with self.assertRaises(BrokerError) as code:
                        broker.request("GET", "/products/by-code/" + quote(query, safe=""))
                    self.assertEqual(code.exception.status, 409)
                with broker.store.connection() as db:
                    broker.store.put(db, "catalogue:shop:1:False", {"payload": {"products": []}, "at": 0})
                with self.assertRaises(BrokerError) as empty:
                    broker.request("GET", "/products/by-code/" + quote("café", safe=""))
                self.assertEqual(empty.exception.status, 404)
                remote.assert_not_called()
        print("LEGACY_TEXT_SEARCH_OK accented_name_http=404 ambiguous_real_code_http=409 ascii_code_http=200 empty_http=404 remote_requests=0")

    def test_scan_uses_active_snapshot_without_network_even_before_outage_is_probed(self):
        with tempfile.TemporaryDirectory() as root:
            broker = OfflineBroker(root)
            broker.online = True
            broker.identity = {"scope": "shop", "server": "http://server", "user_id": 1}
            claims, rights = {"iss": "shop", "sub": "1"}, {"caisse", "vente_nouvelle"}
            with patch.object(broker, "_auth", return_value=({}, claims, rights)), patch.object(broker, "_local_session", return_value={"id": -1}), patch.object(broker, "_session_key", return_value="test"), patch.object(broker, "_remote") as remote:
                with self.assertRaises(BrokerError) as absent:
                    broker.request("GET", "/products/by-code/123")
                self.assertEqual(absent.exception.status, 409)
                with broker.store.connection() as db:
                    broker.store.put(db, "active-catalogue:test", "catalogue:shop:1:True")
                    broker.store.put(db, "catalogue:shop:1:True", {"payload": {"products": [], "company": {}}, "at": 0})
                with self.assertRaises(BrokerError) as empty:
                    broker.request("GET", "/products/by-code/123")
                self.assertEqual(empty.exception.status, 404)
                for status in (401, 403, 423):
                    with patch.object(broker, "_auth", side_effect=BrokerError(status, "Compte verrouillé ou non autorisé")):
                        with self.assertRaises(BrokerError) as denied:
                            broker.request("GET", "/products/by-code/123")
                        self.assertEqual(denied.exception.status, status)
                remote.assert_not_called()

    def test_probe_allows_a_slow_lan_response_without_removing_its_timeout(self):
        with tempfile.TemporaryDirectory() as root:
            broker = OfflineBroker(root)
            with broker.store.connection() as db:
                broker.store.put(db, "servers", ["http://server"])
                broker.store.put(db, "server:http://server", {"shop_id": "shop"})
            with patch.object(broker, "_remote", return_value={"status": "ok", "app": "EasyGest"}) as remote:
                broker.sync()
                remote.assert_called_once_with("http://server", "/health", timeout=2)
            with patch.object(broker, "_remote", side_effect=ConnectionError("timeout")) as remote:
                broker.sync()
                remote.assert_called_once_with("http://server", "/health", timeout=2)

    def test_legacy_archives_remain_stored_but_do_not_count_as_pending(self):
        with tempfile.TemporaryDirectory() as root:
            broker = OfflineBroker(root)
            broker.identity = {"scope": "shop", "server": "http://server", "user_id": 1}
            entries = [{"scope": "http://server:1", "state": state, "snapshot": {"reference": state}} for state in ("archived", "rejected", "synced", "applied", "reviewed")]
            entries += [{"scope": "http://server:1", marker: "date", "snapshot": {"reference": marker}} for marker in ("rejected_at", "archived_at", "synced_at")]
            with broker.store.connection() as db:
                broker.store.put(db, "servers", ["http://server"])
                broker.store.put(db, "server:http://server", {"shop_id": "shop"})
            with patch.object(broker, "_auth", return_value=({}, {}, set())):
                self.assertEqual(broker.state()["pending"], [])
                broker.import_legacy(entries)
                self.assertEqual(broker.state()["pending"], [])
                self.assertEqual({row["reference"] for row in broker.state()["to_review"]}, {"archived", "rejected", "reviewed", "rejected_at", "archived_at"})
                settled = [{"scope": "http://server:1", "state": "reentered", "snapshot": {"reference": "reentered"}}, {"scope": "http://server:1", "reentered_at": "date", "snapshot": {"reference": "reentered-at"}}]
                broker.import_legacy(settled)
                self.assertEqual(len(broker.state()["to_review"]), 5)
                active = {"scope": "http://server:1", "snapshot": {"reference": "live pending"}}
                broker.import_legacy([active])
                self.assertEqual([row["reference"] for row in broker.state()["pending"]], ["live pending"])
            with broker.store.connection() as db:
                retained = [broker.store.get(db, key) for key in broker.store.get(db, "legacy-index")]
                self.assertEqual(retained, [*entries, *settled, active])

    def test_close_matches_the_confirmed_local_or_adopted_id_before_journaling(self):
        with tempfile.TemporaryDirectory() as root:
            broker = OfflineBroker(root)
            rights = {"caisse", "caisse_fermer", "soldes_consulter"}
            for confirmed in (None, 99, -1, 42, 77):
                session = {"id": -1, "uuid": "session", "server_session_id": 77, "baseline": {"id": 42}}
                with patch.object(broker, "_auth", return_value=({"grant": "test"}, {"iss": "shop", "sub": "1"}, rights)), patch.object(broker, "_local_session", return_value=session), patch.object(broker, "_session_key", return_value="test"), patch.object(broker, "_detail", return_value={"expected_cash": 0}), patch.object(broker.store, "append", return_value={"event": {"id": "closing-event"}}) as append:
                    payload = {"cash_session_id": confirmed, "closing_balance": 0}
                    if confirmed == 99:
                        with self.assertRaises(BrokerError) as error:
                            broker.request("POST", "/cash-sessions/close", payload)
                        self.assertEqual(error.exception.status, 409)
                        self.assertNotIn("closed_at", session)
                        append.assert_not_called()
                    else:
                        broker.request("POST", "/cash-sessions/close", payload)
                        append.assert_called_once()
                        self.assertEqual(append.call_args.args[5]["cash_session_id"], confirmed)

    def test_adopted_server_till_id_is_normalized_but_another_till_is_rejected(self):
        with tempfile.TemporaryDirectory() as root:
            broker = OfflineBroker(root)
            session = {"id": -1, "server_session_id": 77, "baseline": {"id": 42}}
            with patch.object(broker, "_auth", return_value=({}, {}, set())), patch.object(broker, "_local_session", return_value=session), patch.object(broker, "_session_key", return_value="test"), patch.object(broker.store, "get", return_value={}):
                with patch("app.offline_broker.SaleCreate.model_validate", side_effect=RuntimeError("schema reached")) as validate:
                    for session_id in (-1, 42, 77, None):
                        with self.assertRaisesRegex(RuntimeError, "schema reached"):
                            broker.sale({"cash_session_id": session_id}, {})
                        validate.assert_called_with({"cash_session_id": None})
                    validate.reset_mock()
                    with self.assertRaises(BrokerError):
                        broker.sale({"cash_session_id": 99}, {})
                    validate.assert_not_called()

    def test_explicit_logout_removes_resume_but_keeps_password_grant(self):
        with tempfile.TemporaryDirectory() as root:
            broker = OfflineBroker(root)
            account = {"server": "http://127.0.0.1:8444", "key": "auth:test", "scope": "shop", "user_id": 1}
            broker.identity = account
            with broker.store.connection() as db:
                broker.store.put(db, "last-login", account)
                broker.store.put(db, "auth:test", {"grant": "retained-for-password-login"})
            broker.logout()
            restarted = OfflineBroker(root)
            with patch.object(restarted, "sync") as sync:
                self.assertIsNone(restarted.resume())
                sync.assert_not_called()
            self.assertIsNone(broker.identity)
            self.assertEqual(restarted.bootstrap()["server"], account["server"])
            with restarted.store.connection() as db:
                self.assertEqual(restarted.store.get(db, "auth:test")["grant"], "retained-for-password-login")
