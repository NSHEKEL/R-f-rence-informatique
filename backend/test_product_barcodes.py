import unittest
from unittest.mock import patch
from urllib.parse import quote

from fastapi import HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError

import test_wholesale as wholesale
from app import stock
from app.models import Product, ProductBarcode, ProductPackaging
from app.offline_crypto import private_key
from app.product_codes import catalogue_code_index, catalogue_scanned_product, scanned_product
from app.routers import offline
from app.routers.products import _product_out
from app.schemas import ProductCreate, ProductUpdate


class ProductBarcodeTests(unittest.TestCase):
    setUp = wholesale.WholesaleTests.setUp
    call = wholesale.WholesaleTests.call
    sell = wholesale.WholesaleTests.sell
    open = wholesale.WholesaleTests.open
    grant = wholesale.WholesaleTests.grant

    def update(self, **values):
        product = self.call(f"/api/products/{self.product.id}")
        return self.call(f"/api/products/{self.product.id}", "PUT", {**product, **values})

    def test_offline_scan_index_preserves_database_normalization_and_product_identity(self):
        self.update(sku=" PADDED ", qr_code="ÉTÉ", barcodes=[{"code": "var/îante", "label": "Variante"}], packagings=[{"name": "Colis", "factor": 6, "barcode": "ÑPACK"}])
        other = self.call("/api/products", "POST", {"name": "Autre", "sku": "PADDED", "qr_code": "été"}, 201)
        with self.sessions() as db:
            products = db.query(Product).all()
            rows = [_product_out(row, True).model_dump(mode="json", exclude_none=True) for row in products]
            index = catalogue_code_index(db, rows)
            for code in ("PADDED", " PADDED ", "ÉTÉ", "été", "var/îante", "VAR/ÎANTE", "ÑPACK", "ñpack", "UNKNOWN"):
                offline = catalogue_scanned_product(rows, code, index)
                try:
                    online, pack, alias = scanned_product(db, code)
                except HTTPException as error:
                    self.assertEqual(error.status_code, 404)
                    self.assertIsNone(offline, code)
                else:
                    self.assertEqual(offline["id"], online.id, code)
                    self.assertEqual(offline["packaging_id"], pack.id if pack else None)
                    self.assertEqual(offline["scanned_label"], alias.label if alias else None)
            self.assertEqual(catalogue_scanned_product(rows, "PADDED", index)["id"], other["id"])
            self.assertEqual(catalogue_scanned_product(rows, "PADDED")["id"], other["id"])
            with self.assertRaises(ValueError):
                catalogue_scanned_product(rows, "ÉTÉ")
            self.assertIsNone(catalogue_scanned_product([], "missing", {}))
        lookup = self.call("/api/products/by-code/" + quote("VAR/ÎANTE", safe=""))
        self.assertEqual(lookup["id"], self.product.id)
        print("OFFLINE_SCAN_IDENTITY_OK padded_sku=True sqlite_accented_codes=True slash_alias=True same_product_id=True")

    def test_signed_catalogue_index_uses_the_serialized_packaging_snapshot(self):
        product = self.update(packagings=[{"name": "Carton", "factor": 6, "barcode": "CARTON-OLD", "price_detail": 500}])
        packaging_id = product["packagings"][0]["id"]

        def change_barcode_after_serialization(db, snapshot):
            with self.sessions() as writer:
                writer.query(ProductPackaging).filter_by(id=packaging_id).update({"barcode": "CARTON-NEW"})
                writer.commit()
            return catalogue_code_index(db, snapshot)

        with self.sessions() as db, patch.object(offline.licensing, "has_feature", return_value=True), patch.object(offline, "signing_key", return_value=private_key()), patch.object(offline, "catalogue_code_index", side_effect=change_barcode_after_serialization):
            body = offline.catalogue(db=db, user=self.user)["payload"]
        cached = next(row for row in body["products"] if row["id"] == self.product.id)
        self.assertEqual(cached["packagings"][0]["barcode"], "CARTON-OLD")
        wrong = catalogue_scanned_product(body["products"], "CARTON-NEW", body["scan_index"])
        print("CATALOGUE_RACE_PROBE snapshot=CARTON-OLD new_code_resolved=" + str(wrong is not None))
        self.assertIsNone(wrong, "Index from a newer database version must not resolve a carton absent from the signed rows")
        matched = catalogue_scanned_product(body["products"], "CARTON-OLD", body["scan_index"])
        self.assertEqual(matched["packaging_id"], packaging_id)
        self.assertEqual((matched["packagings"][0]["factor"], matched["packagings"][0]["price_detail"]), (6, 500))
        with self.sessions() as db:
            self.assertEqual(db.get(ProductPackaging, packaging_id).barcode, "CARTON-NEW")
        print("CATALOGUE_SNAPSHOT_RACE_OK concurrent_update=True old_carton_factor=6 old_carton_price=500 new_code_not_mispriced=True")

    def _catalogue_with_imported_long_location(self, active):
        rayon, emplacement = "R" * 201, "É" * 250
        csv = f"sku;nom;rayon;emplacement\nCSV-LONG;Import long;{rayon};{emplacement}\n"
        imported = self.client.post("/api/products/import", files={"file": ("locations.csv", csv.encode("utf-8"))})
        self.assertEqual(imported.status_code, 200, imported.text)
        self.assertEqual(imported.json(), {"created": 1, "updated": 0, "errors": [], "duplicates": []})
        with self.sessions() as db:
            product = db.query(Product).filter_by(sku="CSV-LONG").one()
            product_id = product.id
            self.assertEqual((product.rayon, product.emplacement), (rayon, emplacement))
            product.active = active
            if not active:
                db.add(Product(name="Doublon historique", sku="csv-long"))
            db.commit()
        self.app.include_router(offline.router)
        with TestClient(self.app, raise_server_exceptions=False) as client, patch.object(offline.licensing, "has_feature", return_value=True), patch.object(offline, "signing_key", return_value=private_key()), patch.object(offline.products, "_product_out", wraps=_product_out) as validate:
            response = client.get("/api/offline/catalogue")
        print(f"CATALOGUE_LONG_LOCATION_PROBE active={active} csv_import_http=200 catalogue_http={response.status_code}")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(all(call.args[0].active for call in validate.call_args_list))
        body = response.json()["payload"]
        self.assertEqual(catalogue_scanned_product(body["products"], self.product.sku, body["scan_index"])["id"], self.product.id)
        if active:
            cached = next(row for row in body["products"] if row["id"] == product_id)
            self.assertEqual((cached["rayon"], cached["emplacement"]), (rayon, emplacement))
            self.assertEqual(catalogue_scanned_product(body["products"], "CSV-LONG", body["scan_index"])["id"], product_id)
        else:
            self.assertNotIn(product_id, [row["id"] for row in body["products"]])
            self.assertIsNone(catalogue_scanned_product(body["products"], "CSV-LONG", body["scan_index"]))
        with self.sessions() as db:
            product = db.get(Product, product_id)
            self.assertEqual((product.rayon, product.emplacement, product.active), (rayon, emplacement, active))
        print(f"CATALOGUE_LONG_LOCATION_OK active={active} location_preserved=True normal_product_scannable=True inactive_validation_skipped=True")

    def test_inactive_imported_long_location_does_not_block_offline_catalogue(self):
        self._catalogue_with_imported_long_location(False)

    def test_active_imported_long_location_does_not_block_offline_catalogue(self):
        self._catalogue_with_imported_long_location(True)

    def test_location_write_limits_remain_enforced(self):
        for schema in (ProductCreate, ProductUpdate):
            for field in ("rayon", "emplacement"):
                for value in (None, "", "R" * 200):
                    self.assertEqual(getattr(schema.model_validate({"name": "Test", "sku": "TEST", field: value}), field), value)
                with self.assertRaises(ValidationError):
                    schema.model_validate({"name": "Test", "sku": "TEST", field: "R" * 201})

    def test_snapshot_index_empty_and_inactive_owner_collisions_match_server(self):
        with self.sessions() as db:
            self.assertEqual(catalogue_code_index(db, []), {})
            first = Product(name="Ancien", sku="Shadowed", active=False)
            db.add(first)
            db.flush()
            db.add(Product(name="Actif", sku="SHADOWED"))
            db.commit()
            rows = [_product_out(row, True).model_dump(mode="json", exclude_none=True) for row in db.query(Product).all()]
            index = catalogue_code_index(db, rows)
            self.assertIsNone(catalogue_scanned_product(rows, "SHADOWED", index))
            with self.assertRaises(HTTPException) as error:
                scanned_product(db, "SHADOWED")
            self.assertEqual(error.exception.status_code, 404)

    def test_variant_lookup_stock_snapshots_and_deactivation(self):
        product = self.update(barcodes=[{"code": "NOVA-RED", "label": "NOVA Rouge"}, {"code": "NOVA-BLUE", "label": "NOVA Bleu"}])
        self.assertEqual(len(product["barcodes"]), 2)
        lookup = self.call("/api/products/by-code/nova-red")
        self.assertEqual((lookup["id"], lookup["scanned_label"]), (self.product.id, "NOVA Rouge"))
        sale = self.sell([{"quantity": 2, "scanned_code": "NOVA-RED"}, {"quantity": 3, "scanned_code": "NOVA-BLUE"}])
        self.assertEqual([line["scanned_label"] for line in sale["items"]], ["NOVA Rouge", "NOVA Bleu"])
        with self.sessions() as db:
            self.assertEqual(stock.inconsistencies(db), [])
            self.assertEqual(stock.quantity(db, self.product.id), 195)
            alias = db.query(ProductBarcode).filter_by(code="NOVA-RED").one()
            self.assertEqual(alias.created_by_id, self.user.id)
            self.assertIsNotNone(alias.created_at)
        self.update(barcodes=[])
        self.call("/api/products/by-code/NOVA-RED", status=404)
        self.assertEqual(self.call(f"/api/sales/{sale['id']}")["items"], sale["items"])
        self.assertEqual(self.call(f"/api/products/{self.product.id}")["barcodes"][0]["active"], False)
        self.call("/api/products", "POST", {"name": "Autre", "sku": "NOVA-RED"}, 400)

    def test_uniqueness_all_code_namespaces_same_product_allowed_and_rollback(self):
        self.update(qr_code="QR-ONLY", barcodes=[{"code": "VAR-ONLY", "label": "Variante"}], packagings=[{"name": "Colis", "factor": 6, "barcode": "PACK-ONLY"}])
        for code in (self.product.sku, "QR-ONLY", "VAR-ONLY", "PACK-ONLY"):
            for field in ("sku", "qr_code"):
                self.call("/api/products", "POST", {"name": "Collision", "sku": "OTHER", field: code.lower()}, 400)
            self.call("/api/products", "POST", {"name": "Collision", "sku": "OTHER", "barcodes": [{"code": code.lower()}]}, 400)
            self.call("/api/products", "POST", {"name": "Collision", "sku": "OTHER", "packagings": [{"name": "Boîte", "factor": 2, "barcode": code.lower()}]}, 400)
        self.update(barcodes=[{"code": self.product.sku, "label": "Même fiche"}])
        self.assertEqual(self.call(f"/api/products/by-code/{self.product.sku}")["id"], self.product.id)
        other = self.call("/api/products", "POST", {"name": "Autre", "sku": "OTHER-OK", "barcodes": [{"code": "FOREIGN"}]}, 201)
        self.assertNotEqual(other["id"], self.product.id)
        self.sell([{"quantity": 1}, {"quantity": 1, "scanned_code": "FOREIGN"}], status=400)
        with self.sessions() as db:
            self.assertEqual(stock.quantity(db, self.product.id), 200)
            self.assertEqual(stock.inconsistencies(db), [])
        self.update(barcodes=[])
        self.sell([{"quantity": 1}])

    def test_empty_duplicate_missing_codes_and_permissions(self):
        self.call("/api/products/by-code/UNKNOWN", status=404)
        product = self.call(f"/api/products/{self.product.id}")
        for codes, status in (([{"code": " "}], 400), ([{"code": "ABC"}, {"code": "abc"}], 400), ([{"id": 9999, "code": "ABC"}], 400)):
            self.call(f"/api/products/{self.product.id}", "PUT", {**product, "barcodes": codes}, status)
        self.assertEqual(self.call(f"/api/products/{self.product.id}")["barcodes"], [])
        self.user.role = "vendeur"
        self.call(f"/api/products/{self.product.id}", "PUT", {**product, "barcodes": [{"code": "DENIED"}]}, 403)

    def test_main_barcode_qr_edit_uniqueness_and_global_variant_search(self):
        from app.routers import search
        self.app.include_router(search.router)
        self.update(barcode="1111111111111", qr_code="QR-OLD", barcodes=[{"code": "VAR-FIND"}])
        self.update(barcode="2222222222222", qr_code="QR-NEW")
        self.assertEqual(self.call("/api/products/by-code/2222222222222")["id"], self.product.id)
        self.call("/api/products/by-code/1111111111111", status=404)
        self.call("/api/products/by-code/QR-OLD", status=404)
        self.assertEqual(self.call("/api/products/by-code/QR-NEW")["id"], self.product.id)
        self.assertEqual(self.call("/api/search?q=VAR-FIND")["products"][0]["id"], self.product.id)
        self.call("/api/products", "POST", {"name": "Autre", "sku": "OTHER-BAR", "barcode": "3333333333333"}, 201)
        product = self.call(f"/api/products/{self.product.id}")
        self.call(f"/api/products/{self.product.id}", "PUT", {**product, "barcode": "3333333333333"}, 400)
        self.assertEqual(self.call("/api/products/by-code/2222222222222")["id"], self.product.id)

    def test_csv_extra_codes_append_and_collision_rolls_back_the_row(self):
        data = "sku;nom;extra_codes\nCSV-NEW;Variante;CSV-RED|CSV-BLUE\n"
        response = self.client.post("/api/products/import", files={"file": ("codes.csv", data.encode(), "text/csv")})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"created": 1, "updated": 0, "errors": [], "duplicates": []})
        red = self.call("/api/products/by-code/CSV-RED")
        self.assertEqual(red["id"], self.call("/api/products/by-code/CSV-BLUE")["id"])
        data = "sku;nom;extra_codes\nCSV-COLLISION;Conflit;CSV-RED\n"
        response = self.client.post("/api/products/import", files={"file": ("codes.csv", data.encode(), "text/csv")})
        self.assertEqual(response.json()["created"], 0)
        self.assertEqual(len(response.json()["errors"]), 1)
        self.call("/api/products/by-code/CSV-COLLISION", status=404)

    def test_replace_variant_in_place_delete_and_preserve_sale_history(self):
        original = self.update(barcodes=[{"code": "OLD-QR", "label": "Variante"}])["barcodes"][0]
        sold = self.sell([{"quantity": 1, "scanned_code": "OLD-QR"}])
        changed = self.update(barcodes=[{**original, "code": "NEW-QR"}])["barcodes"][0]
        self.assertEqual(changed["id"], original["id"])
        self.call("/api/products/by-code/OLD-QR", status=404)
        self.assertEqual(self.call("/api/products/by-code/new-qr")["scanned_label"], "Variante")
        self.sell([{"quantity": 1, "scanned_code": "NEW-QR"}])
        self.assertEqual(self.call(f"/api/sales/{sold['id']}")["items"][0]["scanned_code"], "OLD-QR")
        self.call("/api/products", "POST", {"name": "Autre", "sku": "NEW-QR"}, 400)
        self.update(barcodes=[])
        self.call("/api/products/by-code/NEW-QR", status=404)
        self.assertFalse(self.call(f"/api/products/{self.product.id}")["barcodes"][0]["active"])

    def test_variant_replacement_collision_and_empty_leave_original_untouched(self):
        rows = self.update(barcodes=[{"code": "KEEP-ONE"}, {"code": "KEEP-TWO"}])["barcodes"]
        product = self.call(f"/api/products/{self.product.id}")
        for code in ("keep-two", " "):
            self.call(f"/api/products/{self.product.id}", "PUT", {**product, "barcodes": [{**rows[0], "code": code}]}, 400)
        self.call("/api/products", "POST", {"name": "Autre", "sku": "OTHER-QR", "qr_code": "FOREIGN-QR"}, 201)
        self.call(f"/api/products/{self.product.id}", "PUT", {**product, "barcodes": [{**rows[0], "code": "foreign-qr"}]}, 400)
        self.assertEqual(self.call("/api/products/by-code/KEEP-ONE")["id"], self.product.id)
