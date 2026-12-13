export type TreasuryAction = "deposit_create" | "expense_create" | "cash_in" | "cash_out" | "correction_in" | "correction_out" | "withdrawal_create" | "transfer_create" | "advance_create";
export interface TreasuryFields { amount: string; date: string; reason: string; bank: string; target: string; employee: string; method: string; category: string }
export function treasuryId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}
export function treasuryOperation(action: TreasuryAction, fields: TreasuryFields, id: string) {
  const amount = Number(fields.amount);
  if (!Number.isFinite(amount) || amount <= 0 || !fields.reason.trim()) throw new Error("Montant positif et motif obligatoires.");
  const date = new Date(fields.date);
  if (!fields.date || Number.isNaN(date.getTime())) throw new Error("Date et heure obligatoires.");
  const payload: Record<string, unknown> = { client_id: id, amount, date: date.toISOString(), reason: fields.reason.trim() };
  let kind: string = action;
  if (["cash_in", "cash_out", "correction_in", "correction_out"].includes(action)) {
    kind = "cash_movement_create";
    Object.assign(payload, { type: action.endsWith("_in") ? "in" : "out", kind: action.startsWith("correction") ? "correction" : "movement", payment_method: "Espèces" });
  }
  if (["deposit_create", "withdrawal_create"].includes(action)) {
    if (!Number(fields.bank)) throw new Error("Choisissez un compte bancaire.");
    payload.account_id = Number(fields.bank);
  }
  if (action === "deposit_create") Object.assign(payload, { deposit_date: payload.date, method: "Espèces", note: payload.reason });
  if (action === "expense_create") Object.assign(payload, { label: payload.reason, note: payload.reason, payment_method: fields.method,
    category: (fields.category || "").trim() || "Divers",
    bank_account_id: fields.method === "Banque" ? Number(fields.bank) : null });
  if (action === "transfer_create") {
    if (!Number(fields.target)) throw new Error("Choisissez la caisse destinataire.");
    payload.target_session_id = Number(fields.target);
  }
  if (action === "advance_create") {
    if (!Number(fields.employee)) throw new Error("Choisissez un travailleur.");
    Object.assign(payload, { employee_id: Number(fields.employee), bank_account_id: fields.method === "Banque" ? Number(fields.bank) : null });
  }
  if (["expense_create", "advance_create"].includes(action) && fields.method === "Banque" && !Number(fields.bank)) throw new Error("Choisissez un compte bancaire.");
  return { remote_id: id, kind, payload };
}
