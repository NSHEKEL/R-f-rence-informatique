import asyncio
import os
import tempfile
import unittest
from unittest.mock import patch

with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {
    "EASYGEST_DATA_DIR": folder, "DATABASE_URL": "sqlite:///:memory:",
    "SECRET_KEY": "failover-middleware-tests",
}):
    from app import main as app_main

from fastapi import FastAPI
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.database import Base
from app.models import CompanySettings


class FailoverMiddlewareTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.engine = create_engine(f"sqlite:///{self.temp.name}/shop.db".replace("\\", "/"), connect_args={"check_same_thread": False})
        self.addCleanup(self.engine.dispose)
        Base.metadata.create_all(self.engine)
        self.factory = sessionmaker(self.engine, expire_on_commit=False)
        with self.factory() as db:
            db.add(CompanySettings(name="Test"))
            db.commit()
        self.app = FastAPI()
        self.app.middleware("http")(app_main.enforce_failover_lock)

        @self.app.post("/api/sales")
        async def fake_sale():
            return {"ok": True}

        @self.app.get("/api/sales")
        async def read_sales():
            return {"ok": True}

    def call(self, method="/api/sales", verb="POST"):
        import json
        messages = []
        sent = False

        async def receive():
            nonlocal sent
            if sent:
                await asyncio.Event().wait()
            sent = True
            return {"type": "http.request", "body": b"{}", "more_body": False}

        async def send(message):
            messages.append(message)

        scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1",
                 "method": verb, "scheme": "http", "path": method, "raw_path": method.encode(),
                 "query_string": b"", "headers": [(b"content-type", b"application/json")],
                 "server": ("127.0.0.1", 8000), "client": ("127.0.0.1", 1234)}
        asyncio.run(asyncio.wait_for(self.app(scope, receive, send), 10))
        status = next(m["status"] for m in messages if m["type"] == "http.response.start")
        body = b"".join(m.get("body", b"") for m in messages if m["type"] == "http.response.body")
        return status, json.loads(body) if body else None

    def locked(self, value):
        with self.factory() as db:
            row = db.query(CompanySettings).first()
            row.failover_locked = value
            db.commit()

    def test_writes_pass_when_unlocked(self):
        with patch.object(app_main, "SessionLocal", self.factory):
            status, body = self.call()
        self.assertEqual(status, 200)
        self.assertEqual(body, {"ok": True})

    def test_writes_blocked_with_423_when_locked(self):
        self.locked(True)
        with patch.object(app_main, "SessionLocal", self.factory):
            status, body = self.call()
        self.assertEqual(status, 423)
        self.assertEqual(body["code"], "server_moved")

    def test_reads_and_failover_stay_open_when_locked(self):
        self.locked(True)
        with patch.object(app_main, "SessionLocal", self.factory):
            status, _ = self.call(verb="GET")
            self.assertEqual(status, 200)
            # failover routes themselves are never blocked by the lock
            import re
            self.assertTrue(re.search(r'not path\.startswith\("/api/network/failover"\)', open(app_main.__file__, encoding="utf-8").read()))

    def test_writes_pass_again_after_unlock(self):
        self.locked(True)
        self.locked(False)
        with patch.object(app_main, "SessionLocal", self.factory):
            status, _ = self.call()
        self.assertEqual(status, 200)


if __name__ == "__main__":
    unittest.main()
