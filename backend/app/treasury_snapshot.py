from datetime import timezone

from .models import BankAccount, BankDeposit, BankWithdrawal, CashMovement, CashSession, Employee, Expense, StaffAdvance, User


def snapshot(db, current_balances=None):
    from .routers.bank import _account_balance
    from .routers.cash import session_amounts
    users = {row.id: row for row in db.query(User)}
    employees = {row.id: row for row in db.query(Employee)}
    sessions = {row.id: row for row in db.query(CashSession)}
    current = {row["id"]: row.get("expected_cash") for row in current_balances or []}
    cash_reports = []
    for row in sessions.values():
        expected = row.expected_balance
        if row.closed_at is None:
            if row.id in current:
                expected = current[row.id]
            else:
                expected = session_amounts(db, row).expected_cash
        cash_reports.append({"id": row.id, "date": row.business_day or (row.opened_at.date().isoformat() if row.opened_at else ""),
                             "amount": expected, "seller_email": users[row.opened_by_id].email if row.opened_by_id in users else ""})

    def responsible(user_id):
        user = users.get(user_id)
        return {"seller": user.name if user else "", "seller_email": user.email if user else ""}

    def common(row, when, reason, method, user_id):
        when = when.replace(tzinfo=timezone.utc) if when and when.tzinfo is None else when
        return {"id": row.id, "amount": row.amount, "date": when.isoformat() if when else None,
                "reason": reason or "", "payment_method": method or "", **responsible(user_id)}

    return {
        "funding_sessions": [{"id": row.id, "label": users[row.opened_by_id].name if row.opened_by_id in users else str(row.id),
                              "expected_cash": next((report["amount"] for report in cash_reports if report["id"] == row.id), None),
                              "seller_email": users[row.opened_by_id].email if row.opened_by_id in users else ""}
                             for row in sessions.values() if row.closed_at is None],
        "cash_reports": cash_reports,
        "banks": [{"id": row.id, "label": row.label or row.bank_name, "balance": _account_balance(db, row.id)}
                  for row in db.query(BankAccount).filter_by(is_active=True)],
        "employees": [{"id": row.id, "label": row.full_name} for row in employees.values() if row.is_active],
        "sessions": [{"id": row.id, "label": users[row.opened_by_id].name if row.opened_by_id in users else str(row.id),
                      "user_id": row.opened_by_id, "seller_email": users[row.opened_by_id].email if row.opened_by_id in users else ""}
                     for row in sessions.values() if row.closed_at is None],
        "movements": [{**common(row, row.created_at, row.reason, row.payment_method, row.user_id),
                       "cashier_email": users[sessions[row.session_id].opened_by_id].email if row.session_id in sessions and sessions[row.session_id].opened_by_id in users else "",
                       "type": row.type, "kind": row.kind, "session_id": row.session_id, "transfer_id": row.transfer_id}
                      for row in db.query(CashMovement)],
        "deposits": [{**common(row, row.deposit_date, row.note, row.method, row.created_by_id),
                      "account_id": row.account_id, "status": row.status, "session_id": row.cash_session_id}
                     for row in db.query(BankDeposit)],
        "withdrawals": [{**common(row, row.date, row.reason, row.payment_method, row.user_id),
                         "account_id": row.account_id, "session_id": row.cash_session_id}
                        for row in db.query(BankWithdrawal)],
        "advances": [{**common(row, row.date, row.reason, row.payment_method, row.user_id),
                      "employee": employees[row.employee_id].full_name if row.employee_id in employees else str(row.employee_id),
                      "bank_account_id": row.bank_account_id, "employee_id": row.employee_id, "session_id": row.cash_session_id}
                     for row in db.query(StaffAdvance)],
        "bank_expenses": [{**common(row, row.date, row.label, row.payment_method, row.created_by_id), "bank_account_id": row.bank_account_id}
                          for row in db.query(Expense).filter(Expense.bank_account_id.isnot(None))],
    }
