"""Tables of the central service.

They deliberately live in their own database: a shop database only holds the
licence state its own installation received, never another client's data.
"""

from datetime import datetime, timezone

from sqlalchemy import (
    Boolean,
    Column,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import relationship

from .database import Base


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


class GlobalAdmin(Base):
    """Owner of the software: full access to every client of the console."""

    __tablename__ = "global_admins"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String, nullable=False, default="Administrateur Global")
    email = Column(String, unique=True, index=True, nullable=False)
    hashed_password = Column(String, nullable=False)
    is_active = Column(Boolean, default=True, nullable=False)
    last_login = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=utcnow)


class Feature(Base):
    """One capability of EasyGest that a plan may allow or not."""

    __tablename__ = "features"

    id = Column(Integer, primary_key=True, index=True)
    code = Column(String, unique=True, index=True, nullable=False)
    name = Column(String, nullable=False)
    description = Column(Text, default="")
    section = Column(String, default="Général")
    is_active = Column(Boolean, default=True, nullable=False)
    position = Column(Integer, default=0)


class Plan(Base):
    """Commercial formula (Business, Entreprise, ...) — never hard coded."""

    __tablename__ = "plans"

    id = Column(Integer, primary_key=True, index=True)
    code = Column(String, unique=True, index=True, nullable=False)
    name = Column(String, nullable=False)
    description = Column(Text, default="")
    price = Column(Float, default=0)
    currency = Column(String, default="FCFA")
    duration_days = Column(Integer, default=365)
    grace_days = Column(Integer, default=7)
    is_active = Column(Boolean, default=True, nullable=False)
    # Offered on the "Choisissez votre formule" screen of a new installation.
    is_public = Column(Boolean, default=True, nullable=False)
    position = Column(Integer, default=0)
    created_at = Column(DateTime, default=utcnow)

    rights = relationship(
        "PlanFeature", back_populates="plan", cascade="all, delete-orphan"
    )


class PlanFeature(Base):
    """ON/OFF switch of one feature inside one plan."""

    __tablename__ = "plan_features"
    __table_args__ = (UniqueConstraint("plan_id", "feature_id"),)

    id = Column(Integer, primary_key=True, index=True)
    plan_id = Column(Integer, ForeignKey("plans.id"), nullable=False)
    feature_id = Column(Integer, ForeignKey("features.id"), nullable=False)
    allowed = Column(Boolean, default=False, nullable=False)

    plan = relationship("Plan", back_populates="rights")
    feature = relationship("Feature")


class Client(Base):
    """Company using EasyGest, as known by the software owner."""

    __tablename__ = "clients"

    id = Column(Integer, primary_key=True, index=True)
    company = Column(String, nullable=False, index=True)
    manager = Column(String, default="")
    phone = Column(String, default="")
    email = Column(String, default="", index=True)
    address = Column(String, default="")
    city = Column(String, default="")
    # RCCM / identifiant fiscal et secteur d'activité, fournis (avec
    # consentement) par la boutique lors de sa première configuration.
    rccm = Column(String, default="")
    sector = Column(String, default="")
    note = Column(Text, default="")
    # "À propos de nous" pushed to the shop at the next synchronisation.
    about = Column(Text, default="")
    # Short code typed on the phone to reach this shop's sales from anywhere.
    mobile_code = Column(String, unique=True, index=True, nullable=True)
    # Automatic background updates of the shop installations, owner-controlled.
    auto_update = Column(Boolean, default=True)
    created_at = Column(DateTime, default=utcnow)

    admins = relationship(
        "ClientAdmin", back_populates="client", cascade="all, delete-orphan"
    )
    licenses = relationship(
        "License", back_populates="client", cascade="all, delete-orphan"
    )
    installations = relationship(
        "Installation", back_populates="client", cascade="all, delete-orphan"
    )


class ClientAdmin(Base):
    """Administrator account of a shop, managed from the owner's console.

    The password never travels in clear: only its hash is stored here and
    handed to the installation, which creates or updates the matching local
    account at the next synchronisation.
    """

    __tablename__ = "client_admins"
    __table_args__ = (UniqueConstraint("client_id", "email", name="uq_client_admin"),)

    id = Column(Integer, primary_key=True, index=True)
    client_id = Column(Integer, ForeignKey("clients.id"), nullable=False)
    name = Column(String, nullable=False, default="Administrateur")
    email = Column(String, nullable=False, index=True)
    hashed_password = Column(String, default="")
    is_active = Column(Boolean, default=True, nullable=False)
    # Removed from the console: the shop deactivates the account instead of
    # deleting it, so its history of sign-ins and sales stays readable.
    is_removed = Column(Boolean, default=False, nullable=False)
    updated_at = Column(DateTime, default=utcnow, onupdate=utcnow)
    created_at = Column(DateTime, default=utcnow)

    client = relationship("Client", back_populates="admins")


# Licence states, in the order they appear in the console.
STATUS_ACTIVE = "active"
STATUS_SUSPENDED = "suspended"
STATUS_EXPIRED = "expired"
STATUS_REVOKED = "revoked"
STATUS_LABELS = {
    STATUS_ACTIVE: "Active",
    STATUS_SUSPENDED: "Suspendue",
    STATUS_EXPIRED: "Expirée",
    STATUS_REVOKED: "Révoquée",
}


class License(Base):
    """Right to use EasyGest, for one client and one installation."""

    __tablename__ = "licenses"

    id = Column(Integer, primary_key=True, index=True)
    client_id = Column(Integer, ForeignKey("clients.id"), nullable=False)
    key = Column(String, unique=True, index=True, nullable=False)
    plan_id = Column(Integer, ForeignKey("plans.id"), nullable=False)
    starts_at = Column(DateTime, default=utcnow)
    ends_at = Column(DateTime, nullable=True)
    grace_days = Column(Integer, default=7)
    status = Column(String, default=STATUS_ACTIVE, index=True)
    suspended_reason = Column(String, default="")
    created_at = Column(DateTime, default=utcnow)

    client = relationship("Client", back_populates="licenses")
    plan = relationship("Plan")
    installations = relationship("Installation", back_populates="license")


class Installation(Base):
    """One computer (or one shop server) running EasyGest."""

    __tablename__ = "installations"
    offline_public_key = Column(Text, default="")

    id = Column(Integer, primary_key=True, index=True)
    client_id = Column(Integer, ForeignKey("clients.id"), nullable=False)
    license_id = Column(Integer, ForeignKey("licenses.id"), nullable=True)
    uid = Column(String, unique=True, index=True, nullable=False)
    # Shared secret proving the installation is the one that registered.
    token = Column(String, nullable=False)
    hostname = Column(String, default="")
    version = Column(String, default="")
    users_count = Column(Integer, default=0)
    last_seen = Column(DateTime, nullable=True)
    resync_requested = Column(Boolean, default=False)
    plan_recovery_pending = Column(Boolean, default=False)
    last_sync = Column(DateTime, nullable=True)
    cash_balances = Column(Text, default="{}")
    last_ip = Column(String, default="")
    is_revoked = Column(Boolean, default=False, nullable=False)
    # Magasin identity: several installations of one client are the owner's
    # shops (e.g. Abidjan, Bouaké). Reported by the shop itself, editable
    # from the console. is_active disables a shop without losing its history.
    shop_name = Column(String, default="")
    city = Column(String, default="", index=True)
    address = Column(String, default="")
    manager = Column(String, default="")
    is_active = Column(Boolean, default=True, nullable=False)
    created_at = Column(DateTime, default=utcnow)

    client = relationship("Client", back_populates="installations")
    license = relationship("License", back_populates="installations")


class MirrorUser(Base):
    """Account allowed to consult the shop from the phone.

    The shop pushes the hash of its own accounts, so signing in on the phone
    uses the very same password as at the counter and no password ever
    travels or is stored in clear.
    """

    __tablename__ = "mirror_users"
    __table_args__ = (UniqueConstraint("client_id", "email", name="uq_mirror_user"),)

    id = Column(Integer, primary_key=True, index=True)
    client_id = Column(Integer, ForeignKey("clients.id"), nullable=False)
    email = Column(String, nullable=False, index=True)
    name = Column(String, default="")
    role = Column(String, default="")
    hashed_password = Column(String, default="")
    cash_permissions = Column(Text, default="[]")
    is_active = Column(Boolean, default=True, nullable=False)
    updated_at = Column(DateTime, default=utcnow, onupdate=utcnow)


class MirrorSale(Base):
    """Copy of a shop sale, pushed by the shop for remote consultation.

    Read only: the phone never writes into a shop, and this copy holds no
    other client's data.
    """

    __tablename__ = "mirror_sales"
    __table_args__ = (
        UniqueConstraint("client_id", "reference", name="uq_mirror_sale"),
        UniqueConstraint("client_id", "installation_uid", "operation_id", name="uq_mirror_offline_sale"),
    )

    id = Column(Integer, primary_key=True, index=True)
    client_id = Column(Integer, ForeignKey("clients.id"), nullable=False)
    # Which magasin (installation) produced the sale; older copies may lack it.
    installation_uid = Column(String, default="", index=True)
    reference = Column(String, nullable=False, index=True)
    date = Column(DateTime, nullable=True, index=True)
    total = Column(Float, default=0)
    returned_total = Column(Float, default=0)
    status = Column(String, default="")
    payment_method = Column(String, default="")
    customer = Column(String, default="")
    seller = Column(String, default="")
    seller_email = Column(String, default="", index=True)
    items = Column(Text, default="[]")
    operation_id = Column(String(64), nullable=True)
    provisional = Column(Boolean, default=False)
    offline_original = Column(Text, default="")
    excluded = Column(Boolean, default=False)
    exclusion = Column(Text, default="")
    updated_at = Column(DateTime, default=utcnow, onupdate=utcnow)


class MirrorOperationLock(Base):
    __tablename__ = "mirror_operation_locks"

    client_id = Column(Integer, ForeignKey("clients.id"), primary_key=True)
    installation_uid = Column(String, primary_key=True)
    operation_id = Column(String(64), primary_key=True)


class MirrorExclusion(Base):
    __tablename__ = "mirror_exclusions"
    __table_args__ = (UniqueConstraint("client_id", "installation_uid", "operation_id", name="uq_mirror_exclusion"),)

    id = Column(Integer, primary_key=True)
    client_id = Column(Integer, ForeignKey("clients.id"), nullable=False)
    installation_uid = Column(String, nullable=False)
    operation_id = Column(String(64), nullable=False)
    payload = Column(Text, nullable=False)


class OfflineDelegation(Base):
    __tablename__ = "offline_delegations"
    id = Column(String(64), primary_key=True)
    installation_uid = Column(String, nullable=False, index=True)
    device_id = Column(String(64), nullable=False)
    public_key = Column(Text, nullable=False)
    grant = Column(Text, nullable=False)
    seller_email = Column(String, nullable=False)
    expires_at = Column(DateTime, nullable=False)
    active = Column(Boolean, default=True, nullable=False)


class MirrorReturn(Base):
    """Copy of a credit note, so returns show up on the phone as well."""

    __tablename__ = "mirror_returns"
    __table_args__ = (
        UniqueConstraint("client_id", "reference", name="uq_mirror_return"),
    )

    id = Column(Integer, primary_key=True, index=True)
    client_id = Column(Integer, ForeignKey("clients.id"), nullable=False)
    installation_uid = Column(String, default="", index=True)
    reference = Column(String, nullable=False, index=True)
    sale_reference = Column(String, default="")
    date = Column(DateTime, nullable=True, index=True)
    total = Column(Float, default=0)
    reason = Column(Text, default="")
    customer = Column(String, default="")
    seller = Column(String, default="")
    seller_email = Column(String, default="", index=True)
    items = Column(Text, default="[]")
    updated_at = Column(DateTime, default=utcnow, onupdate=utcnow)


class MirrorExpense(Base):
    """Copy of a shop expense, so spending shows up on the phone as well."""

    __tablename__ = "mirror_expenses"
    __table_args__ = (
        UniqueConstraint("client_id", "remote_id", name="uq_mirror_expense"),
    )

    id = Column(Integer, primary_key=True, index=True)
    client_id = Column(Integer, ForeignKey("clients.id"), nullable=False)
    installation_uid = Column(String, default="", index=True)
    remote_id = Column(Integer, nullable=False)
    date = Column(DateTime, nullable=True, index=True)
    label = Column(String, default="")
    category = Column(String, default="")
    amount = Column(Float, default=0)
    seller = Column(String, default="")
    seller_email = Column(String, default="", index=True)
    updated_at = Column(DateTime, default=utcnow, onupdate=utcnow)


class AdminLog(Base):
    """Every administrative action, with what changed."""

    __tablename__ = "admin_logs"

    id = Column(Integer, primary_key=True, index=True)
    admin_id = Column(Integer, ForeignKey("global_admins.id"), nullable=True)
    admin_name = Column(String, default="")
    client_id = Column(Integer, ForeignKey("clients.id"), nullable=True)
    client_name = Column(String, default="")
    action = Column(String, nullable=False, index=True)
    old_value = Column(Text, default="")
    new_value = Column(Text, default="")
    created_at = Column(DateTime, default=utcnow, index=True)


class MirrorSupportRequest(Base):
    """Copy of a shop's « Assistance et support » request.

    Written by the shop push, managed (status, internal note) on the console.
    """

    __tablename__ = "mirror_support_requests"
    __table_args__ = (
        UniqueConstraint(
            "client_id", "installation_uid", "local_id", name="uq_support_req"
        ),
    )

    STATUSES = ("nouvelle", "en_cours", "resolue", "fermee")

    id = Column(Integer, primary_key=True, index=True)
    client_id = Column(Integer, ForeignKey("clients.id"), nullable=False)
    installation_uid = Column(String, default="", index=True)
    local_id = Column(Integer, nullable=False)
    name = Column(String, default="")
    email = Column(String, default="")
    subject = Column(String, default="")
    category = Column(String, default="assistance", index=True)
    message = Column(Text, default="")
    status = Column(String, default="nouvelle", nullable=False, index=True)
    internal_note = Column(Text, default="")
    # Whether the alert e-mail actually left the server (never pretend).
    email_sent = Column(Boolean, default=False, nullable=False)
    email_attempts = Column(Integer, default=0, nullable=False)
    email_error = Column(String, default="")
    created_at = Column(DateTime, default=utcnow)
    updated_at = Column(DateTime, default=utcnow, onupdate=utcnow)


class PendingTransfer(Base):
    """Inter-store transfer relayed between two installations.

    The emitting shop pushes it (authenticated like its mirror); the
    destination shop polls it and marks it received once the goods are
    counted in. Read-only for everyone else.
    """

    __tablename__ = "pending_transfers"

    STATUSES = ("pending", "received")

    id = Column(Integer, primary_key=True, index=True)
    installation_uid = Column(String, default="", index=True)
    from_shop = Column(String, default="")
    to_shop = Column(String, default="", index=True)
    reference = Column(String, default="")
    items = Column(Text, default="")  # JSON [{product_name, quantity}]
    note = Column(String, default="")
    status = Column(String, default="pending", index=True)
    created_at = Column(DateTime, default=utcnow)
    received_at = Column(DateTime, nullable=True)


class CentralSetting(Base):
    """Owner-level configuration editable from the console.

    Key/value rows, e.g. the support contacts shown to a blocked shop.
    """

    __tablename__ = "central_settings"

    key = Column(String, primary_key=True)
    value = Column(Text, default="")


class MobileOperation(Base):
    """A write operation sent from the phone, relayed to the shop database.

    The phone only ever queues the operation; the shop installation pulls it,
    applies it to its own database with the same business rules as the desktop
    app, then acknowledges the outcome. Nothing is ever written to a parallel
    store: the shop database stays the single source of truth.
    """

    __tablename__ = "mobile_operations"
    __table_args__ = (
        UniqueConstraint("client_id", "remote_id", name="uq_mobile_op_remote"),
    )

    STATUSES = ("pending", "applied", "rejected")

    id = Column(Integer, primary_key=True, index=True)
    client_id = Column(Integer, ForeignKey("clients.id"), nullable=False)
    installation_uid = Column(String, default="", index=True)
    remote_id = Column(String, default="")
    kind = Column(String, default="", index=True)
    payload = Column(Text, default="")  # JSON
    status = Column(String, default="pending", index=True)
    detail = Column(Text, default="")
    created_by_email = Column(String, default="")
    created_by_name = Column(String, default="")
    created_at = Column(DateTime, default=utcnow)
    applied_at = Column(DateTime, nullable=True)
