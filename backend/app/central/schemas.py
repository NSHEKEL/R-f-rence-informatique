"""Payloads of the central API."""

from datetime import datetime
from typing import Optional
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field


class AdminLogin(BaseModel):
    email: str
    password: str


class AdminSetup(BaseModel):
    name: str = ""
    email: str
    password: str


class SetupState(BaseModel):
    needed: bool


class Token(BaseModel):
    access_token: str
    token_type: str = "bearer"


class AdminOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    name: str
    email: str
    last_login: Optional[datetime] = None


class FeatureOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    code: str
    name: str
    description: str = ""
    section: str = ""


class PlanRight(BaseModel):
    code: str
    name: str
    section: str = ""
    allowed: bool


class PlanOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    code: str
    name: str
    description: str = ""
    price: float = 0
    currency: str = "FCFA"
    duration_days: int = 365
    grace_days: int = 7
    is_active: bool = True
    is_public: bool = True
    clients_count: int = 0
    rights: list[PlanRight] = []


class PlanCreate(BaseModel):
    code: str
    name: str
    description: str = ""
    price: float = 0
    currency: str = "FCFA"
    duration_days: int = 365
    grace_days: int = 7
    is_public: bool = True


class PlanUpdate(BaseModel):
    name: Optional[str] = None
    description: Optional[str] = None
    price: Optional[float] = None
    currency: Optional[str] = None
    duration_days: Optional[int] = None
    grace_days: Optional[int] = None
    is_active: Optional[bool] = None
    is_public: Optional[bool] = None
    position: Optional[int] = None


class PlanRightUpdate(BaseModel):
    """One ON/OFF switch of the "Formules & Droits" screen."""

    feature_code: str
    allowed: bool


class PublicPlan(BaseModel):
    """What a fresh installation shows on "Choisissez votre formule"."""

    code: str
    name: str
    description: str = ""
    price: float = 0
    currency: str = "FCFA"
    duration_days: int = 365
    features: list[str] = []


class InstallationOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    uid: str
    hostname: str = ""
    version: str = ""
    users_count: int = 0
    last_seen: Optional[datetime] = None
    last_sync: Optional[datetime] = None
    last_ip: str = ""
    is_revoked: bool = False
    shop_name: str = ""
    city: str = ""
    address: str = ""
    manager: str = ""
    is_active: bool = True
    online: bool = False


class LicenseOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    key: str
    plan_code: str
    plan_name: str
    starts_at: Optional[datetime] = None
    ends_at: Optional[datetime] = None
    grace_days: int = 7
    status: str
    status_label: str = ""
    suspended_reason: str = ""
    days_left: Optional[int] = None


class ClientRow(BaseModel):
    """One line of "Mes clients"."""

    id: int
    company: str
    manager: str = ""
    phone: str = ""
    email: str = ""
    city: str = ""
    installation_uid: str = ""
    plan_code: str = ""
    plan_name: str = ""
    starts_at: Optional[datetime] = None
    ends_at: Optional[datetime] = None
    status: str = ""
    status_label: str = ""
    last_seen: Optional[datetime] = None
    last_sync: Optional[datetime] = None
    version: str = ""
    users_count: int = 0
    online: bool = False


class ClientPage(BaseModel):
    total: int
    page: int
    pages: int
    rows: list[ClientRow]


class ClientAdminOut(BaseModel):
    id: int
    name: str
    email: str
    is_active: bool
    has_password: bool = False
    updated_at: Optional[datetime] = None


class ClientAdminCreate(BaseModel):
    name: str = "Administrateur"
    email: str
    password: str


class ClientAdminUpdate(BaseModel):
    name: Optional[str] = None
    email: Optional[str] = None
    password: Optional[str] = None
    is_active: Optional[bool] = None


class ClientAbout(BaseModel):
    about: str = ""


class ClientDetail(BaseModel):
    id: int
    company: str
    manager: str = ""
    phone: str = ""
    email: str = ""
    address: str = ""
    city: str = ""
    rccm: str = ""
    sector: str = ""
    note: str = ""
    about: str = ""
    auto_update: bool = True
    created_at: Optional[datetime] = None
    license: Optional[LicenseOut] = None
    installations: list[InstallationOut] = []
    features: list[str] = []
    admins: list[ClientAdminOut] = []


class ClientCreate(BaseModel):
    company: str
    manager: str = ""
    phone: str = ""
    email: str = ""
    address: str = ""
    city: str = ""
    rccm: str = ""
    sector: str = ""
    note: str = ""
    plan_code: str
    duration_days: Optional[int] = None


class ClientUpdate(BaseModel):
    company: Optional[str] = None
    manager: Optional[str] = None
    phone: Optional[str] = None
    email: Optional[str] = None
    address: Optional[str] = None
    city: Optional[str] = None
    rccm: Optional[str] = None
    sector: Optional[str] = None
    note: Optional[str] = None
    auto_update: Optional[bool] = None


class PlanChange(BaseModel):
    plan_code: str


class LicenseAction(BaseModel):
    """ACTIVER / SUSPENDRE / RÉACTIVER / EXPIRER."""

    action: str
    reason: str = ""


class LicenseRenew(BaseModel):
    ends_at: Optional[datetime] = None
    duration_days: Optional[int] = None
    grace_days: Optional[int] = None


class LogOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    admin_name: str = ""
    client_name: str = ""
    action: str
    old_value: str = ""
    new_value: str = ""
    created_at: datetime


class DashboardStats(BaseModel):
    clients: int = 0
    per_plan: dict[str, int] = {}
    active: int = 0
    trials: int = 0
    expired: int = 0
    suspended: int = 0
    revoked: int = 0
    expiring_soon: int = 0
    online: int = 0
    offline: int = 0
    installations: int = 0
    new_installations: int = 0
    signups: list[dict] = []


class RegisterRequest(BaseModel):
    """First configuration of a new installation."""

    company: str
    manager: str = ""
    phone: str = ""
    email: str = ""
    address: str = ""
    city: str = ""
    rccm: str = ""
    sector: str = ""
    # Display name of this workstation/shop in the console.
    installation_name: str = ""
    plan_code: str = ""  # empty -> trial "essai" (30 days)
    installation_uid: str
    hostname: str = ""
    version: str = ""
    users_count: int = 1


class SyncRequest(BaseModel):
    installation_uid: str
    token: str
    version: str = ""
    users_count: int = 0
    # Formula the shop already had, used only if its installation must be
    # re-created after the central database was rebuilt.
    plan_code: str = ""
    # Shop name, same use: the re-created client is not « Client EasyGest ».
    company: str = ""


class MirrorUserIn(BaseModel):
    email: str
    name: str = ""
    role: str = ""
    hashed_password: str = ""
    is_active: bool = True
    cash_permissions: list[str] = []


class MirrorSaleIn(BaseModel):
    reference: str
    operation_id: Optional[str] = Field(default=None, max_length=64)
    date: Optional[datetime] = None
    total: float = 0
    returned_total: float = 0
    status: str = ""
    payment_method: str = ""
    customer: str = ""
    seller: str = ""
    seller_email: str = ""
    items: list = []


class MirrorReturnIn(BaseModel):
    reference: str
    sale_reference: str = ""
    date: Optional[datetime] = None
    total: float = 0
    reason: str = ""
    customer: str = ""
    seller: str = ""
    seller_email: str = ""
    items: list = []


class MirrorSupportRequestIn(BaseModel):
    local_id: int
    name: str = ""
    email: str = ""
    subject: str = ""
    category: str = "assistance"
    message: str = ""
    created_at: Optional[datetime] = None


class MirrorExpenseIn(BaseModel):
    remote_id: int
    date: Optional[datetime] = None
    label: str = ""
    category: str = ""
    amount: float = 0
    seller: str = ""
    seller_email: str = ""


class MirrorCashSessionIn(BaseModel):
    cash_sales: Optional[float] = None
    mobile_money_sales: Optional[float] = None
    other_sales: Optional[float] = None
    expenses_total: Optional[float] = None
    refunds_total: Optional[float] = None
    entries_total: Optional[float] = None
    exits_total: Optional[float] = None
    kept_balance: Optional[float] = None
    remitted_amount: Optional[float] = None
    mobile_money_to_cash: bool = False
    key: str
    seller_email: str
    expected_cash: Optional[float] = None
    closed: bool = False


class MirrorCashBalancesIn(BaseModel):
    day: str
    generated_at: datetime
    sessions: list[MirrorCashSessionIn] = []


class MirrorExclusionIn(BaseModel):
    operation_id: UUID
    actor_id: int = Field(gt=0)
    reason: str = Field(min_length=5, max_length=1000)
    reviewed_at: float = Field(ge=0, allow_inf_nan=False)
    event_hash: str = Field(pattern="^[0-9a-f]{64}$")


class MirrorRequest(BaseModel):
    """Copy a shop pushes so its sales can be read from a phone."""

    installation_uid: str
    token: str
    users: list[MirrorUserIn] = []
    sales: list[MirrorSaleIn] = []
    offline_exclusions: list[MirrorExclusionIn] = Field(default_factory=list, max_length=200)
    returns: list[MirrorReturnIn] = []
    expenses: list[MirrorExpenseIn] = []
    expense_deletions: list[int] = []
    support_requests: list[MirrorSupportRequestIn] = []
    cash_balances: Optional[MirrorCashBalancesIn] = None
    # Magasin identity self-declared by the shop (its own company settings).
    shop_name: str = ""
    city: str = ""
    address: str = ""
    # True on the last batch of a history replay: clears the resync request.
    resync_done: bool = False


class LicenseAnswer(BaseModel):
    """Signed statement handed back to an installation."""

    license: str
    public_key: str = ""
    token: str = ""


# ---------- Assistance et support ----------
class SupportRequestOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    client_id: int
    client_name: str = ""
    installation_uid: str = ""
    shop_name: str = ""
    local_id: int
    name: str = ""
    email: str = ""
    subject: str = ""
    category: str = ""
    message: str = ""
    status: str = ""
    internal_note: str = ""
    email_sent: bool = False
    email_attempts: int = 0
    email_error: str = ""
    created_at: Optional[datetime] = None


class SupportRequestUpdate(BaseModel):
    status: Optional[str] = None
    internal_note: Optional[str] = None


class MagasinUpdate(BaseModel):
    shop_name: Optional[str] = None
    city: Optional[str] = None
    address: Optional[str] = None
    manager: Optional[str] = None
    is_active: Optional[bool] = None


class MagasinStats(BaseModel):
    installation_uid: str
    shop_name: str = ""
    city: str = ""
    manager: str = ""
    is_active: bool = True
    ventes: int = 0
    chiffre_affaires: float = 0
    ventes_jour: int = 0
    ca_jour: float = 0
    top_produits: list = []
    derniere_vente: Optional[datetime] = None


# ---------- Relais de transferts inter-magasins ----------
class TransferItemIn(BaseModel):
    product_name: str
    quantity: float = Field(gt=0, allow_inf_nan=False)


class TransferPushIn(BaseModel):
    """Emission relayed to the central service for the destination shop."""

    installation_uid: str
    token: str
    reference: str = ""
    to_shop: str = ""
    note: str = ""
    items: list[TransferItemIn] = []


class TransferPendingOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    reference: str
    from_shop: str
    note: str
    items: str = ""
    created_at: datetime


class TransferReceivedIn(BaseModel):
    installation_uid: str
    token: str


class SupportSettings(BaseModel):
    """Contact channels shown to a shop whose licence has expired."""

    phone: str = ""
    email: str = ""
    whatsapp: str = ""
