from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from ..auth import get_current_user
from ..database import get_db
from ..models import Customer, User
from ..permissions import has_permission, require_any_permission, require_permission
from ..schemas import CustomerCreate, CustomerOut

router = APIRouter(prefix="/api/customers", tags=["customers"])


@router.get("", response_model=list[CustomerOut])
def list_customers(
    db: Session = Depends(get_db),
    _: User = Depends(require_permission("clients")),
):
    return db.query(Customer).order_by(Customer.name).all()


@router.get("/search", response_model=list[CustomerOut])
def search_customers(
    q: str = "",
    db: Session = Depends(get_db),
    _: User = Depends(get_current_user),
):
    """Attach a customer to a ticket without exposing the whole file."""
    term = q.strip()
    if len(term) < 2:
        return []
    like = f"%{term}%"
    return (
        db.query(Customer)
        .filter((Customer.name.ilike(like)) | (Customer.phone.ilike(like)))
        .order_by(Customer.name)
        .limit(10)
        .all()
    )


@router.post("", response_model=CustomerOut, status_code=201)
def create_customer(
    payload: CustomerCreate,
    db: Session = Depends(get_db),
    _: User = Depends(get_current_user),
):
    customer = Customer(**payload.model_dump())
    db.add(customer)
    db.commit()
    db.refresh(customer)
    return customer


@router.get("/{customer_id}", response_model=CustomerOut)
def get_customer(
    customer_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_any_permission("clients", "vente_nouvelle")),
):
    customer = db.query(Customer).get(customer_id)
    if not customer:
        raise HTTPException(status_code=404, detail="Client introuvable")
    if has_permission(db, current_user, "clients"):
        return customer
    return {"id": customer.id, "name": customer.name}


@router.put("/{customer_id}", response_model=CustomerOut)
def update_customer(
    customer_id: int,
    payload: CustomerCreate,
    db: Session = Depends(get_db),
    _: User = Depends(require_permission("clients_gerer")),
):
    customer = db.query(Customer).get(customer_id)
    if not customer:
        raise HTTPException(status_code=404, detail="Client introuvable")
    for key, value in payload.model_dump().items():
        setattr(customer, key, value)
    db.commit()
    db.refresh(customer)
    return customer


@router.delete("/{customer_id}", status_code=204)
def delete_customer(
    customer_id: int,
    db: Session = Depends(get_db),
    _: User = Depends(require_permission("clients_gerer")),
):
    customer = db.query(Customer).get(customer_id)
    if not customer:
        raise HTTPException(status_code=404, detail="Client introuvable")
    db.delete(customer)
    db.commit()
