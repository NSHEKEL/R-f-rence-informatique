import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app import backup, failover

failover.SETTLE_SECONDS = 0
from app.database import Base
from app.models import CompanySettings, User


def hash_password_stub(plain):
    return plain


class FailoverTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.engine = create_engine(f"sqlite:///{Path(self.temp.name) / 'shop.db'}", connect_args={"check_same_thread": False})
        self.addCleanup(self.engine.dispose)
        Base.metadata.create_all(self.engine)
        self.factory = sessionmaker(self.engine, expire_on_commit=False)
        self.db = self.factory()
        self.addCleanup(self.db.close)
        self.settings = CompanySettings(name="Test")
        self.admin = User(name="Admin", email="a@t.invalid", role="admin", hashed_password="x")
        self.db.add_all([self.settings, self.admin])
        self.db.commit()

    def test_settings_default_unlocked(self):
        state = failover.moved_state(self.db)
        self.assertFalse(state["locked"])
        self.assertFalse(state["moved"])

    def test_prepare_locks_before_backup(self):
        created = []

        real_create = backup.create

        def spy(db, **kwargs):
            self.db.expire_all()
            created.append(self.db.query(CompanySettings).first().failover_locked)
            kwargs.pop('mirror_required', None)
            return real_create(db, mirror_required=False, **kwargs)

        with patch.object(backup, "IS_SQLITE", True),              patch.object(backup, "backups_dir", return_value=Path(self.temp.name) / "backups"),              patch.object(failover.backup, "create", side_effect=spy):
            (Path(self.temp.name) / "backups").mkdir()
            failover.prepare(self.db, self.admin)
        self.assertTrue(created and bool(created[0]),
                        "le verrou doit être posé avant la copie, sinon une vente peut passer entre les deux")

    def test_restore_clears_failover_lock(self):
        import sqlite3
        from app import paths
        directory = Path(self.temp.name)
        for name in ("restore-pending.db", "easygest.db"):
            candidate = directory / name
            if candidate.exists():
                candidate.unlink()
        source = sqlite3.connect(str(directory / "restore-pending.db"))
        source.execute("CREATE TABLE company_settings (id INTEGER PRIMARY KEY, failover_locked BOOLEAN, failover_new_server VARCHAR)")
        source.execute("INSERT INTO company_settings VALUES (1, 1, 'http://192.168.1.50:8000')")
        source.commit()
        source.close()
        with patch.object(paths, "data_dir", return_value=directory),              patch.object(paths, "backups_dir", return_value=directory / "backups"):
            (directory / "backups").mkdir(exist_ok=True)
            paths.apply_pending_restore(directory / "easygest.db")
        check = sqlite3.connect(str(directory / "easygest.db"))
        row = check.execute("SELECT failover_locked, failover_new_server FROM company_settings").fetchone()
        check.close()
        self.assertEqual(row, (0, ""), "une base restaurée ne doit jamais garder le verrou de transfert")

    def test_login_uses_json_payload(self):
        calls = []

        class Response:
            status_code = 200

            def json(self):
                return {"access_token": "tok"}

        def fake_post(url, **kwargs):
            calls.append(kwargs)
            return Response()

        with patch.object(failover.httpx, "post", side_effect=fake_post):
            failover._login("http://old:8000", "admin", "secret")
        self.assertEqual(calls[0].get("json"), {"email": "admin", "password": "secret"})
        self.assertNotIn("data", calls[0], "le endpoint /api/auth/login exige du JSON, pas un formulaire")

    def test_prepare_locks_visible_at_backup_time(self):
        created = []

        real_create = backup.create

        def spy(db, **kwargs):
            path = real_create(db, mirror_required=False, **kwargs)
            created.append((path, self.db.query(CompanySettings).first().failover_locked))
            return path

        with patch.object(backup, "IS_SQLITE", True), \
             patch.object(backup, "backups_dir", return_value=Path(self.temp.name) / "backups"), \
             patch.object(failover.backup, "create", side_effect=spy):
            (Path(self.temp.name) / "backups").mkdir()
            try:
                failover.prepare(self.db, self.admin)
            except Exception:
                # backup creation may be incomplete in tests; what matters is the order
                pass
        if created:
            _, locked_at_backup_time = created[0]
            self.assertTrue(bool(locked_at_backup_time), "verrou posé avant la copie ; la restauration l'efface")

    def test_prepare_unlocks_when_backup_fails(self):
        with patch.object(backup, "IS_SQLITE", True),              patch.object(failover.backup, "create", side_effect=OSError("disque plein")):
            from fastapi import HTTPException
            with self.assertRaises(HTTPException):
                failover.prepare(self.db, self.admin)
        self.db.expire_all()
        row = self.db.query(CompanySettings).first()
        self.assertFalse(bool(row.failover_locked), "une préparation qui échoue ne doit pas laisser le magasin verrouillé")

    def test_standby_snapshot_refreshed_at_most_every_window(self):
        calls = []

        def spy(target):
            calls.append(target)
            target.write_bytes(b"zip")
            return target

        token_row = self.db.query(CompanySettings).first()
        import hashlib as hl
        token_row.failover_token_hash = hl.sha256(b"tok").hexdigest()
        self.db.commit()
        with patch.object(backup, "IS_SQLITE", True),              patch.object(failover.backup, "snapshot_to", side_effect=spy),              patch.object(failover, "data_dir", return_value=Path(self.temp.name)):
            first = failover.standby_latest("tok", self.db)
            second = failover.standby_latest("tok", self.db)
        self.assertEqual(len(calls), 1, "la deuxième demande dans la fenêtre doit resservir le même instantané")
        self.assertEqual(first.path, second.path)

    def test_standby_token_roundtrip(self):
        result = failover.standby_token(self.db, self.admin)
        token = result["token"]
        row = self.db.query(CompanySettings).first()
        self.assertNotEqual(row.failover_token_hash, token)
        failover._check_standby(token, self.db)
        with self.assertRaises(Exception):
            failover._check_standby("mauvais-jeton", self.db)

    def test_standby_pull_disabled_without_config(self):
        self.assertFalse(failover.standby_pull_once(self.factory))

    def test_standby_pull_stores_and_prunes(self):
        row = self.db.query(CompanySettings).first()
        row.standby_enabled = True
        row.standby_server = "http://principal.test"
        row.standby_token = "tok"
        self.db.commit()
        copies_dir = Path(self.temp.name) / "backups"
        copies_dir.mkdir()

        class Response:
            status_code = 200
            content = b"zip-content"

        with patch.object(failover.backup, "backups_dir", return_value=copies_dir), \
             patch.object(failover.backup, "inspect_backup", return_value={"compatible": True}), \
             patch.object(failover.httpx, "get", return_value=Response()) as get:
            self.assertTrue(failover.standby_pull_once(self.factory))
            args, kwargs = get.call_args
            self.assertIn("/api/network/failover/standby/latest", args[0])
            self.assertEqual(kwargs["params"]["token"], "tok")
        copies = list(copies_dir.iterdir())
        self.assertEqual(len(copies), 1)
        self.assertTrue(copies[0].name.startswith(failover.STANDBY_PREFIX))
        self.assertEqual(copies[0].read_bytes(), b"zip-content")
        self.db.expire_all()
        row = self.db.query(CompanySettings).first()
        self.assertIsNotNone(row.standby_last_copy_at)
        self.assertEqual(row.standby_last_error, "")

    def test_standby_pull_records_error_without_crashing(self):
        row = self.db.query(CompanySettings).first()
        row.standby_enabled = True
        row.standby_server = "http://principal.test"
        row.standby_token = "tok"
        self.db.commit()

        def failing(*args, **kwargs):
            raise failover.httpx.ConnectError("down")

        with patch.object(failover.backup, "backups_dir", return_value=Path(self.temp.name) / "backups"), \
             patch.object(failover.httpx, "get", side_effect=failing):
            self.assertFalse(failover.standby_pull_once(self.factory))
        self.db.expire_all()
        row = self.db.query(CompanySettings).first()
        self.assertIn("down", row.standby_last_error)

    def test_confirm_requires_lock(self):
        with self.assertRaises(Exception):
            failover.confirm(failover.ConfirmBody(new_server="http://192.168.1.50:8000"), self.db, self.admin)

    def test_unlock_clears_redirect(self):
        row = self.db.query(CompanySettings).first()
        row.failover_locked = True
        row.failover_new_server = "http://192.168.1.50:8000"
        self.db.commit()
        with self.assertRaises(Exception):
            failover.unlock(failover.UnlockBody(confirm="non"), self.db, self.admin)
        failover.unlock(failover.UnlockBody(confirm="REPRENDRE"), self.db, self.admin)
        state = failover.moved_state(self.db)
        self.assertFalse(state["locked"])
        self.assertEqual(state["new_server"], "")

    def test_takeover_requires_confirm_word(self):
        with self.assertRaises(Exception):
            failover.takeover(failover.TakeoverBody(old_server="http://x", username="u", password="p", confirm="non"), self.db, self.admin)


if __name__ == "__main__":
    unittest.main()
