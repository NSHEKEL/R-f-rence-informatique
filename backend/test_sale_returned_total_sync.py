"""returned_total travels from the shop copy to the central mirror row."""
import sys
import unittest
from datetime import datetime

sys.path.insert(0, ".")

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.central.models import Base as CentralBase, MirrorSale
from app.central.schemas import MirrorSaleIn


class ReturnedTotalSync(unittest.TestCase):
    def test_schema_accepts_returned_total(self):
        row = MirrorSaleIn(reference="VNT-1", total=15000, returned_total=4200)
        self.assertEqual(row.returned_total, 4200)

    def test_schema_defaults_to_zero_for_old_shops(self):
        row = MirrorSaleIn(reference="VNT-1", total=15000)
        self.assertEqual(row.returned_total, 0)

    def test_mirror_row_persists_it(self):
        engine = create_engine("sqlite:///:memory:")
        CentralBase.metadata.create_all(engine)
        db = sessionmaker(bind=engine)()
        row = MirrorSale(client_id=1, reference="VNT-1", total=15000, returned_total=4200, date=datetime.now())
        db.add(row)
        db.commit()
        stored = db.query(MirrorSale).one()
        self.assertEqual(stored.returned_total, 4200)
        self.assertEqual(stored.total - stored.returned_total, 10800)

    def test_seed_migration_declares_the_column(self):
        from app.central.seed import ADDED_COLUMNS
        self.assertIn("returned_total", ADDED_COLUMNS["mirror_sales"])


if __name__ == "__main__":
    unittest.main()
