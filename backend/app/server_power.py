import ctypes
import logging
import sys


def prevent_server_sleep(enabled: bool) -> bool:
    if not enabled or sys.platform != "win32":
        return False
    try:
        result = ctypes.windll.kernel32.SetThreadExecutionState(0x80000000 | 0x00000001)
        if not result:
            logging.getLogger(__name__).warning("SERVER_POWER anti-veille refusée par Windows")
        return bool(result)
    except (AttributeError, OSError):
        logging.getLogger(__name__).exception("SERVER_POWER anti-veille indisponible")
        return False
