import unittest
from unittest.mock import Mock, patch

from app.server_power import prevent_server_sleep


class ServerPowerTests(unittest.TestCase):
    def test_server_keeps_system_awake_not_screen(self):
        kernel = Mock()
        kernel.SetThreadExecutionState.return_value = 1
        with patch("app.server_power.sys.platform", "win32"), patch("app.server_power.ctypes.windll", create=True) as dll:
            dll.kernel32 = kernel
            self.assertTrue(prevent_server_sleep(True))
            kernel.SetThreadExecutionState.assert_called_once_with(0x80000001)

    def test_disabled_and_other_platform_are_noops(self):
        with patch("app.server_power.sys.platform", "linux"), patch("app.server_power.ctypes.windll", create=True) as dll:
            self.assertFalse(prevent_server_sleep(True))
            self.assertFalse(prevent_server_sleep(False))
            dll.kernel32.SetThreadExecutionState.assert_not_called()

    def test_windows_refusal_is_nonfatal(self):
        with patch("app.server_power.sys.platform", "win32"), patch("app.server_power.ctypes.windll", create=True) as dll:
            dll.kernel32.SetThreadExecutionState.return_value = 0
            self.assertFalse(prevent_server_sleep(True))
