def report(snapshot, permissions, email, full_view, date_from=None, date_to=None, sort="desc", funding_full_view=None):
    if date_from and date_to and date_from > date_to:
        raise ValueError("La date de début doit précéder la date de fin")

    def visible(row):
        return full_view or (row.get("cashier_email", row.get("seller_email")) or "").lower() == email.lower()

    def in_period(row):
        day = (row.get("date") or "")[:10]
        return bool(day) and (not date_from or day >= date_from.isoformat()) and (not date_to or day <= date_to.isoformat())

    def rows(key, allowed=True):
        return sorted([{**row} for row in snapshot.get(key, []) if allowed and visible(row) and in_period(row)],
                      key=lambda row: (row.get("date") or "", row.get("id", 0)), reverse=sort == "desc")

    treasury = "tresorerie_consulter" in permissions
    banks_allowed = treasury and bool({"versements_gerer", "versements_valider"} & permissions)
    payroll = "paie_payer" in permissions
    data = {
        "permissions": sorted(permissions),
        "banks": [{**row, "balance": row.get("balance") if "soldes_consulter" in permissions else None}
                  for row in snapshot.get("banks", [])] if banks_allowed or payroll or (treasury and "depenses_gerer" in permissions) else [],
        "employees": snapshot.get("employees", []) if payroll else [],
        "sessions": snapshot.get("sessions", []) if "caisse_operations" in permissions else [],
        "movements": rows("movements", bool({"caisse_operations", "recette_enregistrer"} & permissions)),
        "deposits": rows("deposits", banks_allowed),
        "withdrawals": rows("withdrawals", banks_allowed),
        "advances": rows("advances", payroll),
    }
    data["totals"] = {"cash_in": sum(row["amount"] for row in data["movements"] if row["type"] == "in"),
                      "cash_out": sum(row["amount"] for row in data["movements"] if row["type"] == "out"),
                      "receipts": sum(row["amount"] for row in data["movements"] if row["type"] == "in" and row.get("kind") == "movement"),
                      "deposits": sum(row["amount"] for row in data["deposits"] if row["status"] == "validé"),
                      "withdrawals": sum(row["amount"] for row in data["withdrawals"]),
                      "advances": sum(row["amount"] for row in data["advances"])}
    funding = sorted([dict(row) for row in snapshot.get("funding_sessions", []) if
                      (full_view if funding_full_view is None else funding_full_view) or (row.get("seller_email") or "").lower() == email.lower()],
                     key=lambda row: (-(row.get("expected_cash") or 0), row["id"]) if "soldes_consulter" in permissions else (row["id"],)) if {"caisse_operations", "depenses_gerer", "caisse_fermer"} & permissions else []
    data["recommended_funding_id"] = funding[0]["id"] if funding and "soldes_consulter" in permissions else None
    if "soldes_consulter" not in permissions:
        for row in funding:
            row["expected_cash"] = None
    data["funding_sessions"] = funding
    cash_rows = [row for row in snapshot.get("cash_reports", []) if in_period(row)
                 and ((full_view and "clotures_consulter" in permissions) or (row.get("seller_email") or "").lower() == email.lower())]
    data["totals"]["expected_cash_sessions"] = (sum(row["amount"] for row in cash_rows)
        if "soldes_consulter" in permissions and cash_rows and all(row.get("amount") is not None for row in cash_rows) else None)
    if "soldes_consulter" in permissions:
        for bank in data["banks"]:
            events = [(row.get("date") or "", row["amount"]) for row in snapshot.get("deposits", [])
                      if row.get("account_id") == bank["id"] and row.get("status") == "validé"]
            for key, account_key in (("withdrawals", "account_id"), ("bank_expenses", "bank_account_id"), ("advances", "bank_account_id")):
                events.extend((row.get("date") or "", -row["amount"]) for row in snapshot.get(key, []) if row.get(account_key) == bank["id"])
            bank["opening"] = sum(amount for day, amount in events if day and date_from and day[:10] < date_from.isoformat())
            bank["closing"] = sum(amount for day, amount in events if day and (not date_to or day[:10] <= date_to.isoformat()))
            bank["period_flow"] = bank["closing"] - bank["opening"]
    if "soldes_consulter" not in permissions:
        for row in data["movements"]:
            row["amount"] = None
        for key in ("cash_in", "cash_out", "receipts"):
            data["totals"][key] = None
    return data
