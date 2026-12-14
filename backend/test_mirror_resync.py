"""Central resync: when the rebuilt central copy answers « resync », the shop
rewinds its cursors and replays the whole window in consecutive batches."""
import sys
import unittest
from datetime import datetime, timedelta
from unittest import mock

sys.path.insert(0, ".")

from app import remote_sales
from app.models import CompanySettings
from test_mirror_delta import make_db, add_sale


class FakeState:
    token = "tok"
    central_url = "https://central.test"
    installation_uid = "uid-test"


class MirrorResync(unittest.TestCase):
    def test_resync_rewinds_cursors_and_replays_until_caught_up(self):
        db = make_db()
        for _ in range(12):
            add_sale(db)
        db.add(CompanySettings(name="Shop"))
        db.commit()
        settings = db.query(CompanySettings).first()
        # Simulate a shop whose cursors already walked past everything.
        newest = add_sale(db)
        settings.mirror_sale_cursor = newest.id
        settings.mirror_return_cursor = 999
        settings.mirror_expense_cursor = 999
        db.commit()

        calls = []

        def fake_post(url, payload):
            calls.append(payload)
            return {"status": "ok", "resync": len(calls) == 1, "excluded_operations": []}

        with mock.patch("app.licensing.state", return_value=FakeState()), \
             mock.patch("app.licensing._post", side_effect=fake_post), \
             mock.patch("app.remote_sales.time.sleep", lambda *_: None):
            remote_sales.push(db)

        db.refresh(settings)
        # Several batches went out: the first triggered the rewind, the next
        # ones replayed the window until nothing advanced any more.
        self.assertGreaterEqual(len(calls), 2)
        total_rows_sent = sum(len(call["sales"]) for call in calls[1:])
        self.assertGreaterEqual(total_rows_sent, 13)  # overlap resends included
        # And the cursor ends up back at the newest row, so the copy is complete.
        self.assertEqual(settings.mirror_sale_cursor, newest.id)
        # Empty returns table: the rewound cursor stays at 0 and picks up any
        # future row (id > 0), so nothing is ever skipped.
        self.assertEqual(settings.mirror_return_cursor, 0)

    def test_no_resync_single_push(self):
        db = make_db()
        add_sale(db)
        db.add(CompanySettings(name="Shop"))
        db.commit()
        calls = []

        def fake_post(url, payload):
            calls.append(payload)
            return {"status": "ok", "excluded_operations": []}

        with mock.patch("app.licensing.state", return_value=FakeState()), \
             mock.patch("app.licensing._post", side_effect=fake_post):
            remote_sales.push(db)
        self.assertEqual(len(calls), 1)


if __name__ == "__main__":
    unittest.main()
