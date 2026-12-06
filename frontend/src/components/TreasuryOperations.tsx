import { useCallback, useEffect, useRef, useState } from "react";
import axios, { type AxiosInstance } from "axios";
import api from "../api/client";
import { apiErrorMessage } from "../lib/apiErrors";
import { treasuryOperation, treasuryId } from "../lib/treasuryOperation";
import { exportCsv } from "../lib/exportCsv";
import type { TreasuryAction, TreasuryFields } from "../lib/treasuryOperation";

interface Entry { id: number; date: string; amount: number | null; reason: string; seller: string; employee?: string; type?: string; kind?: string; status?: string; payment_method?: string }
interface TreasuryData {
  permissions: string[];
  banks: { id: number; label: string; balance: number | null; opening?: number; closing?: number; period_flow?: number }[];
  sessions: { id: number; label: string }[];
  employees: { id: number; label: string }[];
  movements: Entry[]; deposits: Entry[]; withdrawals: Entry[]; advances: Entry[];
  totals: Record<string, number | null>;
  installation_uid?: string; stores?: { uid: string; label: string }[]; available?: boolean; last_sync?: string;
}
interface Operation { id: number; remote_id: string; kind: string; status: string; detail: string; created_at: string }
const labels: Record<TreasuryAction, string> = { deposit_create: "Versement bancaire", expense_create: "Paiement de dépense", cash_in: "Entrée de caisse", cash_out: "Sortie de caisse",
  correction_in: "Correction — entrée", correction_out: "Correction — sortie", withdrawal_create: "Retrait bancaire → caisse", transfer_create: "Transfert entre caisses", advance_create: "Avance au personnel" };
function fieldsNow(): TreasuryFields {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  return { amount: "", date: local, reason: "", bank: "", target: "", employee: "", method: "Espèces" };
}
const money = (value: number | null | undefined) => value == null ? "Non disponible" : `${value.toLocaleString("fr-FR")} FCFA`;
const indicators: Record<string, string> = { sales: "Ventes nettes", expenses: "Dépenses", receipts: "Recettes hors transferts", cash_in: "Mouvements entrants", cash_out: "Mouvements sortants", deposits: "Versements validés", withdrawals: "Retraits bancaires", advances: "Avances au personnel", expected_cash_sessions: "Soldes attendus des sessions de la période" };
const operationLabels: Record<string, string> = { ...labels, cash_movement_create: "Mouvement de caisse" };
const movementLabels: Record<string, string> = { movement: "Mouvement", correction: "Correction", transfer: "Transfert", withdrawal: "Retrait bancaire", advance: "Avance", in: "Entrée", out: "Sortie" };

export default function TreasuryOperations({ mobile = false, token = "", period, sort = "desc", actions, onApplied }: {
  mobile?: boolean; token?: string; period?: { date_from: string; date_to: string }; sort?: "asc" | "desc";
  actions?: TreasuryAction[]; onApplied?: () => Promise<void>;
}) {
  const [data, setData] = useState<TreasuryData | null>(null);
  const [operations, setOperations] = useState<Operation[]>([]);
  const [store, setStore] = useState("");
  const [action, setAction] = useState<TreasuryAction>(actions?.[0] ?? "cash_in");
  const [fields, setFields] = useState(fieldsNow);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const pending = useRef<{ fingerprint: string; id: string } | null>(null);
  const client = useRef<AxiosInstance | null>(null);
  const generation = useRef(0);
  const dateFrom = period?.date_from;
  const dateTo = period?.date_to;
  const load = useCallback(async (signal?: AbortSignal) => {
    const request = ++generation.current;
    const transport = mobile ? (client.current ??= axios.create({ baseURL: "/api/central/mobile" })) : api;
    const headers = mobile ? { Authorization: `Bearer ${token}` } : undefined;
    const [result, statuses] = await Promise.all([
      transport.get<TreasuryData>(mobile ? "/treasury" : "/treasury/history", { headers, params: { date_from: dateFrom, date_to: dateTo, sort, installation_uid: store }, signal }),
      mobile ? transport.get<Operation[]>("/operations", { headers, signal }) : Promise.resolve({ data: [] as Operation[] }),
    ]);
    if (!signal?.aborted && request === generation.current) { setData(result.data); setOperations(statuses.data); }
  }, [mobile, token, dateFrom, dateTo, sort, store]);
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).catch((error) => { if (!controller.signal.aborted) setError(apiErrorMessage(error)); });
    return () => controller.abort();
  }, [load]);
  const permissions = new Set(data?.permissions ?? []);
  const can = (key: string) => permissions.has(key);
  const allowed = (Object.keys(labels) as TreasuryAction[]).filter((kind) => {
    if (actions && !actions.includes(kind)) return false;
    if (kind === "advance_create") return can("paie_payer");
    if (kind === "expense_create") return can("depenses_gerer") && can("tresorerie_consulter");
    if (kind === "deposit_create" || kind === "withdrawal_create") return can("versements_gerer") && can("tresorerie_consulter");
    if (kind === "cash_in") return can("caisse_operations") || can("recette_enregistrer");
    return can("caisse_operations");
  });
  const selected = allowed.includes(action) ? action : allowed[0];
  const change = (key: keyof TreasuryFields, value: string) => setFields((current) => ({ ...current, [key]: value }));
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!selected || busy) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const fingerprint = JSON.stringify({ selected, fields, store: store || data?.installation_uid });
      if (pending.current?.fingerprint !== fingerprint) pending.current = { fingerprint, id: treasuryId() };
      const operation = treasuryOperation(selected, fields, pending.current.id);
      if (mobile) {
        await client.current!.post("/operations", { ...operation, installation_uid: store || data?.installation_uid }, { headers: { Authorization: `Bearer ${token}` } });
        setMessage("Opération en attente de synchronisation avec le magasin.");
      } else {
        const paths: Record<string, string> = { deposit_create: "/bank/deposits", expense_create: "/accounting/expenses", cash_movement_create: "/cash-sessions/movements", withdrawal_create: "/treasury/withdrawals", transfer_create: "/treasury/transfers", advance_create: "/treasury/advances" };
        await api.post(paths[operation.kind], operation.payload);
        setMessage("Opération enregistrée.");
      }
      pending.current = null; setFields((current) => JSON.stringify(current) === JSON.stringify(fields) ? fieldsNow() : current); await load();
      if (!mobile) await onApplied?.();
    } catch (error) { setError(apiErrorMessage(error)); }
    finally { setBusy(false); }
  }
  async function exportReport(format: "pdf" | "xls") {
    if (!data || !can("rapports_exporter")) return;
    try {
      const rows: (string | number)[][] = Object.entries(data.totals).map(([key, value]) => [indicators[key] || key, value ?? "—"] as (string | number)[]).concat(
        data.banks.flatMap((row) => [[`${row.label} — début`, row.opening ?? "—"], [`${row.label} — fin`, row.closing ?? "—"]]));
      const title = `Trésorerie du ${dateFrom ?? "début"} au ${dateTo ?? "aujourd'hui"}`;
      const path = format === "pdf" ? await (await import("../lib/reportPdf")).exportReportPdf("tresorerie.pdf", title, ["Indicateur", "Montant FCFA"], rows)
        : await exportCsv("tresorerie.xls", [title, "Montant FCFA"], rows);
      if (path) setMessage("Export enregistré.");
    } catch (error) { setError(apiErrorMessage(error)); }
  }
  const needBank = selected === "deposit_create" || selected === "withdrawal_create" || (["expense_create", "advance_create"].includes(selected) && fields.method === "Banque");
  return <section className="card space-y-4 p-4">
    <h2 className="font-bold">Opérations de trésorerie</h2>
    {mobile && data?.stores && data.stores.length > 1 && <label className="block text-sm">Magasin<select className="input" value={store || data.installation_uid} onChange={(event) => { setStore(event.target.value); pending.current = null; }}>
      {data.stores.map((row) => <option key={row.uid} value={row.uid}>{row.label}</option>)}
    </select></label>}
    {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
    {message && <p role="status" className="text-sm text-emerald-700">{message}</p>}
    {mobile && data?.available === false && <p className="text-sm text-amber-700">Le magasin doit être mis à jour et synchronisé pour ces opérations.</p>}
    {allowed.length > 0 && <form onSubmit={(event) => void submit(event)} className="grid gap-3 sm:grid-cols-2">
      <label className="text-sm">Opération<select className="input" value={selected} onChange={(event) => setAction(event.target.value as TreasuryAction)}>{allowed.map((kind) => <option key={kind} value={kind}>{labels[kind]}</option>)}</select></label>
      <label className="text-sm">Montant<input className="input" required type="number" min="0.01" step="0.01" value={fields.amount} onChange={(event) => change("amount", event.target.value)} /></label>
      <label className="text-sm">Date et heure<input className="input" required type="datetime-local" value={fields.date} onChange={(event) => change("date", event.target.value)} /></label>
      <label className="text-sm">Motif obligatoire<input className="input" required maxLength={1000} value={fields.reason} onChange={(event) => change("reason", event.target.value)} /></label>
      {["expense_create", "advance_create"].includes(selected) ? <label className="text-sm">Mode<select className="input" value={fields.method} onChange={(event) => change("method", event.target.value)}><option>Espèces</option><option>Banque</option></select></label> : <p className="self-center text-sm">Mode : espèces</p>}
      {needBank && <label className="text-sm">Compte bancaire<select className="input" required value={fields.bank} onChange={(event) => change("bank", event.target.value)}><option value="">Choisir</option>{data?.banks.map((row) => <option key={row.id} value={row.id}>{row.label}</option>)}</select></label>}
      {selected === "transfer_create" && <label className="text-sm">Caisse destinataire<select className="input" required value={fields.target} onChange={(event) => change("target", event.target.value)}><option value="">Choisir une autre caisse ouverte</option>{data?.sessions.map((row) => <option key={row.id} value={row.id}>{row.label} · #{row.id}</option>)}</select></label>}
      {selected === "advance_create" && <label className="text-sm">Travailleur<select className="input" required value={fields.employee} onChange={(event) => change("employee", event.target.value)}><option value="">Choisir</option>{data?.employees.map((row) => <option key={row.id} value={row.id}>{row.label}</option>)}</select></label>}
      <p className="text-xs text-slate-500">Responsable : compte connecté. Les avances sont enregistrées sans retenue automatique sur la paie.</p>
      <button className="btn-primary" disabled={busy || (mobile && !data?.available)}>{busy ? "Enregistrement…" : mobile ? "Envoyer au magasin" : "Enregistrer"}</button>
    </form>}
    <button className="btn-ghost" onClick={() => void load().catch((error) => setError(apiErrorMessage(error)))}>Actualiser les opérations</button>
    {mobile && <ul className="space-y-2 text-sm">{operations.map((row) => <li key={row.id} className="rounded border p-2">{operationLabels[row.kind] ?? row.kind} · {({ pending: "En attente", applied: "Appliquée", rejected: "Refusée" } as Record<string, string>)[row.status] ?? row.status}<p>{row.detail}</p></li>)}</ul>}
    {data && <>
      {mobile && <div className="space-y-1 text-sm"><p>Ventes nettes : {money(data.totals.sales)}</p><p>Dépenses : {money(data.totals.expenses)}</p><p>Recettes hors transferts : {money(data.totals.receipts)}</p><p>Mouvements entrants : {money(data.totals.cash_in)} · sortants : {money(data.totals.cash_out)}</p><p>Somme des soldes attendus des sessions de la période : {money(data.totals.expected_cash_sessions)}</p></div>}
      {data.banks.map((row) => <p key={row.id} className="text-sm">{row.label} · Solde actuel : {money(row.balance)}{row.closing != null && <> · Début de période : {money(row.opening)} · Fin de période : {money(row.closing)}</>}</p>)}
      {([['movements', 'Mouvements de caisse'], ['deposits', 'Versements'], ['withdrawals', 'Retraits bancaires'], ['advances', 'Avances au personnel']] as const).map(([key, label]) => <details key={key}><summary className="cursor-pointer text-sm font-semibold">{label} ({data[key].length})</summary><ul className="space-y-2 py-2 text-sm">{data[key].map((row) => <li key={row.id} className="rounded border p-2">{new Date(row.date).toLocaleString('fr-FR')} · {movementLabels[row.kind ?? ''] ?? ''} {movementLabels[row.type ?? ''] ?? ''} · {money(row.amount)}<p>{row.employee ? `${row.employee} · ` : ''}{row.reason} · {row.seller} · {row.payment_method} {row.status}</p></li>)}</ul></details>)}
      {mobile && can("rapports_exporter") && <div className="flex gap-2"><button className="btn-ghost" onClick={() => void exportReport("pdf")}>Exporter PDF</button><button className="btn-ghost" onClick={() => void exportReport("xls")}>Exporter Excel</button></div>}
    </>}
  </section>;
}
