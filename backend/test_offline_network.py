import threading
import unittest
from contextlib import nullcontext
from unittest.mock import Mock, patch

from app.offline_broker import BrokerError, OfflineBroker


class NetworkAuthorityTests(unittest.TestCase):
    def broker(self, authenticated=False):
        broker = OfflineBroker.__new__(OfflineBroker)
        broker.online = True
        broker.server_reachable = True
        broker.network_last_contact = None
        broker.network_revoked = False
        broker.network_lock = threading.Lock()
        broker.network_generation = 0
        broker.network_server = "http://lan"
        broker.network_token = None
        broker.network_failures = 0
        broker.network_failure_at = None
        broker.network_failure_since = None
        broker.sync_lock = threading.Lock()
        broker.checking = False
        broker.refusal = None
        broker.identity = {"server": "http://lan", "key": "auth", "scope": "shop", "user_id": 1} if authenticated else None
        values = {"servers": ["http://lan"], "server:http://lan": {"shop_id": "shop", "public_key": "public"},
                  "device": {"id": "device", "private_key": "private"}, "auth": {"grant": "grant"}}
        broker.store = Mock()
        broker.store.connection.side_effect = lambda: nullcontext(None)
        broker.store.get.side_effect = lambda db, key, default=None: values.get(key, default)
        broker.store.events.return_value = []
        broker._push_central = Mock()
        broker.state = lambda: {"online": broker.online, "locked": broker.identity is None, "pending": []}
        return broker

    def test_three_spaced_network_failures_and_one_authenticated_recovery(self):
        broker = self.broker()
        for moment, expected in [(0, True), (1, True), (5, True), (6, True), (10, True), (15, False)]:
            with patch("app.offline_broker.time.monotonic", return_value=moment):
                broker._network_result("http://lan", 0, "unreachable")
            self.assertEqual(broker.online, expected)
        self.assertEqual(broker.network_failures, 4)
        broker._network_result("http://lan", 0, "reachable")
        self.assertFalse(broker.online)
        broker._network_result("http://lan", 0, "authenticated")
        self.assertTrue(broker.online)
        self.assertEqual(broker.network_failures, 0)

    def test_intermittent_failures_and_server_errors_never_mean_lan_down(self):
        broker = self.broker()
        for moment in range(0, 300, 5):
            with patch("app.offline_broker.time.monotonic", return_value=moment):
                broker._network_result("http://lan", 0, "unreachable" if moment % 30 == 0 else "authenticated")
            self.assertTrue(broker.online)
        for status in (401, 403, 429, 500, 503):
            broker._remote = Mock(side_effect=BrokerError(status, "reachable refusal"))
            broker.sync(wait=True)
            self.assertTrue(broker.online)
            self.assertTrue(broker.server_reachable)

    def test_authenticated_denials_remain_immediate(self):
        for status in (401, 403, 409):
            broker = self.broker(authenticated=True)
            broker._remote = Mock(side_effect=[{"status": "ok", "app": "EasyGest"}, BrokerError(status, "revoked")])
            with patch("app.offline_broker.sign", return_value="signature"):
                result = broker.sync(wait=True)
            self.assertTrue(result["locked"])
            self.assertTrue(result["revoked"])
            self.assertFalse(result["online"])
            self.assertTrue(broker.server_reachable)
            self.assertEqual(broker.network_failures, 0)

    def test_slow_authenticated_endpoint_is_not_a_transport_outage(self):
        broker = self.broker(authenticated=True)
        broker._remote = Mock(side_effect=[{"status": "ok", "app": "EasyGest"}, ConnectionError("slow status")])
        with patch("app.offline_broker.sign", return_value="signature"):
            result = broker.sync(wait=True)
        self.assertFalse(result["locked"])
        self.assertTrue(result["online"])
        self.assertTrue(broker.server_reachable)

    def test_old_generation_and_other_servers_cannot_overwrite_current_state(self):
        broker = self.broker()
        generation = broker._network_reset("http://lan")
        for _ in range(3):
            broker._network_result("http://lan", generation - 1, "refused")
            broker._network_result("http://old-server", generation, "refused")
        self.assertTrue(broker.online)
        self.assertEqual(broker.network_failures, 0)

    def test_a_second_sync_does_not_start_a_parallel_probe(self):
        broker = self.broker()
        broker._remote = Mock()
        broker.sync_lock.acquire()
        try:
            self.assertTrue(broker.sync()["online"])
            broker._remote.assert_not_called()
        finally:
            broker.sync_lock.release()

    def test_online_only_login_connection_is_probed_without_offline_rights(self):
        broker = self.broker()
        broker.network_token = "online-only-token"
        broker._remote = Mock(return_value={"status": "ok", "app": "EasyGest"})
        broker.online = False
        broker.sync(wait=True)
        self.assertTrue(broker.online)
        self.assertIsNone(broker.identity)
        broker._remote.assert_any_call("http://lan", "/auth/me", token="online-only-token", timeout=10)
        broker._remote.side_effect = [{"status": "ok", "app": "EasyGest"}, BrokerError(403, "account disabled")]
        self.assertTrue(broker.sync(wait=True)["revoked"])
        self.assertIsNone(broker.network_token)


if __name__ == "__main__":
    unittest.main()
