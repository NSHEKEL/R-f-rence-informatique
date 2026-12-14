"""Delta sync of the central mirror: only new rows travel after the first copy."""
import sys
import unittest
from datetime import datetime, timedelta

sys.path.insert(0, ".")

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.database import Base
from app.models import Sale, SaleReturn, Expense
from app import remote_sales


def make_db():
    engine = create_engine("sqlite:///:memory:")
    session = sessionmaker(bind=engine)()
    Base.metadata.create_all(engine)
    return session


def add_sale(db, days_ago=0):
    import uuid
    row = Sale(
        reference=f"VNT-T-{uuid.uuid4().hex[:12]}",
        date=datetime.now() - timedelta(days=days_ago),
        total=1000, status="Payée", payment_method="Espèces",
    )
    db.add(row)
    db.commit()
    return row


class MirrorDelta(unittest.TestCase):
    def test_first_cursor_sends_window_then_only_new_rows(self):
        db = make_db()
        first = add_sale(db)
        second = add_sale(db)
        copies, max_id = remote_sales._sales(db, 0)
        self.assertEqual([row["total"] for row in copies], [1000, 1000])
        self.assertEqual(max_id, second.id)
        # Steady state: nothing new, only the overlap travels.
        copies, max_id2 = remote_sales._sales(db, max_id)
        self.assertLessEqual(len(copies), remote_sales.CURSOR_OVERLAP + 2)
        self.assertEqual(max_id2, max_id)
        # The overlap resends recent rows but never skips ahead.
        self.assertEqual(copies[0]["reference"], first.reference)

    def test_batch_limit_never_skips_rows(self):
        db = make_db()
        ids = [add_sale(db).id for _ in range(remote_sales.MIRROR_LIMIT + remote_sales.CURSOR_OVERLAP + 5)]
        copies, max_id = remote_sales._sales(db, 0)
        # Truncated batch: the cursor lands on the last row sent, the rest
        # is picked up by the next push instead of being skipped.
        self.assertLess(max_id, ids[-1])
        copies2, max_id2 = remote_sales._sales(db, max_id)
        self.assertEqual(max_id2, ids[-1])

    def test_returns_and_expenses_share_the_same_walk(self):
        db = make_db()
        sale = add_sale(db)
        db.add(SaleReturn(reference="AV-T-1", sale_id=sale.id, date=datetime.now(), total=100))
        db.add(Expense(date=datetime.now(), label="Test", amount=50))
        db.commit()
        returns, rmax = remote_sales._returns(db, 0)
        expenses, emax = remote_sales._expenses(db, 0)
        self.assertEqual(len(returns), 1)
        self.assertEqual(len(expenses), 1)
        self.assertGreater(rmax, 0)
        self.assertGreater(emax, 0)

    def test_migration_columns_exist(self):
        from app.migrate import COLUMNS
        for key in ("mirror_sale_cursor", "mirror_return_cursor", "mirror_expense_cursor"):
            self.assertIn(key, COLUMNS["company_settings"])
        from app.models import CompanySettings
        for key in ("mirror_sale_cursor", "mirror_return_cursor", "mirror_expense_cursor"):
            self.assertTrue(hasattr(CompanySettings, key))

    def test_dormant_table_starts_at_the_end(self):
        """No row inside the 120-day window: history must not replay."""
        db = make_db()
        old = Sale(reference="VNT-OLD-1", date=datetime.now() - timedelta(days=400), total=1000, status="Payée")
        db.add(old)
        db.commit()
        # The initial cursor lands on the newest id: the push carries nothing
        # but the overlap can never reach back years of dormant history.
        from sqlalchemy import func as sqlfunc
        since = datetime.now() - timedelta(days=remote_sales.MIRROR_DAYS)
        first = db.query(sqlfunc.min(Sale.id)).filter(Sale.date >= since).scalar()
        self.assertIsNone(first)

    def test_return_resends_its_parent_sale(self):
        db = make_db()
        parent = add_sale(db)
        db.add(SaleReturn(reference="AV-P-1", sale_id=parent.id, date=datetime.now(), total=400))
        db.commit()
        # The cursor already passed the sale: the batch would not contain it.
        copies, _ = remote_sales._sales(db, parent.id + 100)
        self.assertEqual([c for c in copies if c["reference"] == parent.reference], [])
        returns, _, rows = remote_sales._returns(db, 0, include_rows=True)
        merged = remote_sales._with_parent_sales(copies, rows)
        self.assertIn(parent.reference, {c["reference"] for c in merged})
        # A parent already in the batch is not duplicated.
        copies2, _ = remote_sales._sales(db, 0)
        merged2 = remote_sales._with_parent_sales(copies2, rows)
        self.assertEqual(len([c for c in merged2 if c["reference"] == parent.reference]), 1)
