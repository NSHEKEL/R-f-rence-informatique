import json

from fastapi import HTTPException
from sqlalchemy import func, text, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from .models import AppMigration, Product, ProductBarcode, ProductPackaging


def check_code(db, code, product_id=None):
    value = (code or "").strip().lower()
    if not value:
        return
    insert = sqlite_insert if db.bind.dialect.name == "sqlite" else pg_insert
    marker = "product_code_write_lock_v1"
    db.execute(insert(AppMigration).values(name=marker).on_conflict_do_nothing(index_elements=["name"]))
    db.execute(update(AppMigration).where(AppMigration.name == marker).values(name=marker))
    products = db.query(Product.id).filter((func.lower(Product.barcode) == value) | (func.lower(Product.sku) == value) | (func.lower(Product.qr_code) == value)).all()
    packs = db.query(ProductPackaging.product_id).filter(func.lower(ProductPackaging.barcode) == value).all()
    codes = db.query(ProductBarcode.product_id).filter(func.lower(ProductBarcode.code) == value).all()
    if any(row[0] != product_id for row in (*products, *packs, *codes)):
        raise HTTPException(400, "Code déjà utilisé par un autre article ou conditionnement")


def scan_value(code):
    return code.strip().lower()


def _catalogue_index(rows, stored_key):
    index, aliases, packs = {}, {}, {}
    for row in sorted(rows, key=lambda row: row["id"]):
        for field in ("barcode", "sku", "qr_code"):
            key = stored_key(row.get(field))
            if key:
                index.setdefault(key, {"product_id": row["id"], "packaging_id": None, "scanned_label": None})
    for row in rows:
        for alias in row.get("barcodes", []):
            if alias.get("active", True):
                aliases.setdefault(stored_key(alias["code"]), []).append((alias.get("id", 0), row["id"], alias.get("label")))
        for pack in row.get("packagings", []):
            if pack.get("active", True) and pack.get("barcode"):
                packs.setdefault(stored_key(pack["barcode"]), []).append((pack["id"], row["id"]))
    for key, candidates in aliases.items():
        _, product_id, label = min(candidates)
        index[key] = {"product_id": product_id, "packaging_id": None, "scanned_label": label}
    for key, candidates in packs.items():
        packaging_id, product_id = min(candidates)
        index[key] = {"product_id": product_id, "packaging_id": packaging_id, "scanned_label": index.get(key, {}).get("scanned_label") if key in aliases else None}
    product_ids = {row["id"] for row in rows if row.get("active", True)}
    return {key: value for key, value in index.items() if value["product_id"] in product_ids}


def catalogue_code_index(db, rows):
    codes = {row.get(field) for row in rows for field in ("barcode", "sku", "qr_code")}
    codes.update(alias["code"] for row in rows for alias in row.get("barcodes", []) if alias.get("active", True))
    codes.update(pack["barcode"] for row in rows for pack in row.get("packagings", []) if pack.get("active", True) and pack.get("barcode"))
    codes.difference_update((None, ""))
    if not codes:
        return {}
    source = "json_each(:codes)" if db.bind.dialect.name == "sqlite" else "jsonb_array_elements_text(CAST(:codes AS jsonb)) AS codes(value)"
    normalized = dict(db.execute(text(f"SELECT value, lower(value) FROM {source}"), {"codes": json.dumps(sorted(codes), ensure_ascii=False)}).all())
    return _catalogue_index(rows, lambda raw: normalized.get(raw or "", ""))


def catalogue_scanned_product(rows, code, index=None):
    value = scan_value(code)
    if index is None:
        def stored_key(raw):
            raw = raw or ""
            if not value.isascii() or (not raw.isascii() and raw.lower() == value):
                raise ValueError("Actualisez le catalogue pour vérifier ce code avec le serveur")
            return raw.translate(str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz"))

        index = _catalogue_index(rows, stored_key)
    match = index.get(value)
    product = next((row for row in rows if match and row["id"] == match["product_id"] and row.get("active", True)), None)
    return {**product, "scanned_code": code.strip(), "scanned_label": match["scanned_label"], "packaging_id": match["packaging_id"]} if product else None


def scanned_product(db, code):
    value = scan_value(code)
    alias = db.query(ProductBarcode).filter(func.lower(ProductBarcode.code) == value, ProductBarcode.active.is_(True)).order_by(ProductBarcode.id).first()
    pack = db.query(ProductPackaging).filter(func.lower(ProductPackaging.barcode) == value, ProductPackaging.active.is_(True)).order_by(ProductPackaging.id).first()
    product = db.get(Product, pack.product_id if pack else alias.product_id) if pack or alias else db.query(Product).filter(
        (func.lower(Product.barcode) == value) | (func.lower(Product.sku) == value) | (func.lower(Product.qr_code) == value)).order_by(Product.id).first()
    if not product or not product.active:
        raise HTTPException(404, "Article introuvable")
    return product, pack, alias
