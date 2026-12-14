"""Licence self-healing: a central 404 « Installation inconnue » re-registers
the installation instead of cutting the shop off."""
import sys
import unittest
from unittest import mock

sys.path.insert(0, ".")

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.database import Base
from app import licensing
from app.licensing import CentralError
from app.models import LicenseState, CompanySettings


def make_db():
    engine = create_engine("sqlite:///:memory:")
    session = sessionmaker(bind=engine)()
    Base.metadata.create_all(engine)
    return session


class Reregister(unittest.TestCase):
    def test_unknown_installation_reregisters_with_same_plan(self):
        db = make_db()
        db.add(LicenseState(
            installation_uid=licensing.installation_uid(),
            central_url="https://central.test",
            token="old-token",
            plan_code="boutique",
            client_name="Ma Boutique",
        ))
        db.add(CompanySettings(name="Ma Boutique", phone="0700000000"))
        db.commit()

        calls = []

        def fake_post(url, payload):
            calls.append((url, payload))
            if url.endswith("/sync"):
                raise CentralError("Installation inconnue")
            if url.endswith("/register"):
                return {"license": "signed", "token": "new-token", "public_key": "key"}
            raise AssertionError(url)

        class FakeView:
            pass

        with mock.patch("app.licensing._post", side_effect=fake_post), \
             mock.patch("app.licensing._store", return_value=FakeView()):
            licensing.synchronise(db)

        kinds = [url.rsplit("/", 1)[-1] for url, _ in calls]
        self.assertEqual(kinds, ["sync", "register"])
        register_payload = calls[1][1]
        self.assertEqual(register_payload["plan_code"], "boutique")
        self.assertEqual(register_payload["company"], "Ma Boutique")
        self.assertEqual(register_payload["installation_uid"], licensing.installation_uid())

    def test_other_errors_do_not_reregister(self):
        db = make_db()
        db.add(LicenseState(
            installation_uid=licensing.installation_uid(),
            central_url="https://central.test",
            token="old-token",
        ))
        db.commit()
        calls = []

        def fake_post(url, payload):
            calls.append(url)
            raise CentralError("Serveur central injoignable : x")

        with mock.patch("app.licensing._post", side_effect=fake_post):
            licensing.synchronise(db, quiet=True)
        self.assertEqual(len(calls), 1)


if __name__ == "__main__":
    unittest.main()
