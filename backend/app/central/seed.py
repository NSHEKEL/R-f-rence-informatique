"""First start of the central service: features, plans and the first owner."""

import os

from sqlalchemy import inspect, text
from sqlalchemy.orm import Session

from ..features import BASE_FEATURES, FEATURES
from .database import Base, SessionLocal, engine
from .models import Feature, GlobalAdmin, Plan, PlanFeature
from .security import hash_password

# Starting formulas. The console can rename them, change their rights, or add
# others: nothing below is enforced afterwards.
STARTER_PLANS = (
    {
        # Trial created automatically at the first activation: 30 days,
        # all features, no grace — the shop is locked exactly at expiry.
        "code": "essai",
        "name": "Essai 30 jours",
        "description": "Période d'essai gratuite à la première installation",
        "price": 0,
        "duration_days": 30,
        "grace_days": 0,
        "position": 0,
        "features": {spec.code for spec in FEATURES},
    },
    {
        "code": "business",
        "name": "Business",
        "description": "Gestion quotidienne d'un point de vente",
        "price": 0,
        "duration_days": 365,
        "grace_days": 7,
        "position": 1,
        "features": set(BASE_FEATURES),
    },
    {
        "code": "entreprise",
        "name": "Entreprise",
        "description": "Toutes les fonctionnalités, multi-postes et pilotage",
        "price": 0,
        "duration_days": 365,
        "grace_days": 7,
        "position": 2,
        "features": {spec.code for spec in FEATURES},
    },
)


def sync_features(db: Session) -> None:
    """Keep the catalogue aligned with the software's capabilities."""
    known = {row.code: row for row in db.query(Feature).all()}
    for position, spec in enumerate(FEATURES, start=1):
        row = known.get(spec.code)
        if row is None:
            db.add(
                Feature(
                    code=spec.code,
                    name=spec.name,
                    description=spec.description,
                    section=spec.section,
                    position=position,
                )
            )
        else:
            row.name = spec.name
            row.description = spec.description
            row.section = spec.section
            row.position = position
    db.commit()


def _seed_plans(db: Session) -> None:
    features = {row.code: row for row in db.query(Feature).all()}
    for spec in STARTER_PLANS:
        plan = db.query(Plan).filter(Plan.code == spec["code"]).first()
        if plan is None:
            plan = Plan(
                code=spec["code"],
                name=spec["name"],
                description=spec["description"],
                price=spec["price"],
                duration_days=spec["duration_days"],
                grace_days=spec["grace_days"],
                position=spec["position"],
            )
            db.add(plan)
            db.flush()
        existing = {row.feature_id for row in plan.rights}
        for code, feature in features.items():
            if feature.id in existing:
                continue
            db.add(
                PlanFeature(
                    plan_id=plan.id,
                    feature_id=feature.id,
                    allowed=code in spec["features"],
                )
            )
    db.commit()
    _fill_missing_rights(db)


def _fill_missing_rights(db: Session) -> None:
    """Open a newly published capability on the plans already sold.

    A shop that paid for a formula must not lose a screen the day EasyGest
    makes it switchable; the owner turns it off in the console if needed.
    """
    features = db.query(Feature).all()
    for plan in db.query(Plan).all():
        known = {row.feature_id for row in plan.rights}
        for feature in features:
            if feature.id in known:
                continue
            db.add(
                PlanFeature(plan_id=plan.id, feature_id=feature.id, allowed=True)
            )
    db.commit()


def _seed_admin(db: Session) -> None:
    if db.query(GlobalAdmin).count():
        return
    email = os.getenv("CENTRAL_ADMIN_EMAIL", "").strip().lower()
    password = os.getenv("CENTRAL_ADMIN_PASSWORD", "").strip()
    if not email or not password:
        return
    db.add(
        GlobalAdmin(
            name=os.getenv("CENTRAL_ADMIN_NAME", "Administrateur Global"),
            email=email,
            hashed_password=hash_password(password),
        )
    )
    db.commit()


# Columns added after the first release; create_all() never adds them to a
# table the deployed database already has.
ADDED_COLUMNS: dict[str, dict[str, str]] = {
    "clients": {
        "about": "TEXT DEFAULT ''",
        "mobile_code": "VARCHAR",
        "rccm": "VARCHAR DEFAULT ''",
        "sector": "VARCHAR DEFAULT ''",
        "auto_update": "BOOLEAN DEFAULT TRUE",
    },
    "installations": {
        "cash_balances": "TEXT DEFAULT '{}'",
        "shop_name": "VARCHAR DEFAULT ''",
        "city": "VARCHAR DEFAULT ''",
        "address": "VARCHAR DEFAULT ''",
        "manager": "VARCHAR DEFAULT ''",
        "is_active": "BOOLEAN DEFAULT TRUE",
        "resync_requested": "BOOLEAN DEFAULT FALSE",
        "plan_recovery_pending": "BOOLEAN DEFAULT FALSE",
    },
    "mirror_sales": {"installation_uid": "VARCHAR DEFAULT ''", "operation_id": "VARCHAR(64)", "provisional": "BOOLEAN DEFAULT FALSE", "offline_original": "TEXT DEFAULT ''", "excluded": "BOOLEAN DEFAULT FALSE", "exclusion": "TEXT DEFAULT ''", "returned_total": "FLOAT DEFAULT 0"},
    "mirror_returns": {"installation_uid": "VARCHAR DEFAULT ''"},
    "mirror_users": {"cash_permissions": "TEXT DEFAULT '[]'"},
}
ADDED_COLUMNS["installations"]["offline_public_key"] = "TEXT DEFAULT ''"


def _add_missing_columns() -> None:
    insp = inspect(engine)
    tables = set(insp.get_table_names())
    with engine.begin() as conn:
        for table, columns in ADDED_COLUMNS.items():
            if table not in tables:
                continue
            existing = {c["name"] for c in insp.get_columns(table)}
            for column, definition in columns.items():
                if column in existing:
                    continue
                conn.execute(
                    text(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")
                )
        if "mirror_sales" in tables:
            conn.execute(text("CREATE UNIQUE INDEX IF NOT EXISTS uq_mirror_offline_sale ON mirror_sales (client_id, installation_uid, operation_id)"))


def seed() -> None:
    _add_missing_columns()
    Base.metadata.create_all(bind=engine)
    db = SessionLocal()
    try:
        sync_features(db)
        _seed_plans(db)
        _seed_admin(db)
    finally:
        db.close()
