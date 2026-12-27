import { useCallback, useEffect, useRef, useState } from "react";
import axios, { type AxiosInstance } from "axios";
import { ArrowDownLeft, ArrowLeftRight, ArrowUpRight, HandCoins, Landmark, PencilLine, Receipt, Wallet } from "lucide-react";
import api from "../api/client";
import { apiErrorMessage } from "../lib/apiErrors";
import { treasuryOperation, treasuryId } from "../lib/treasuryOperation";
import { exportCsv } from "../lib/exportCsv";
import type { TreasuryAction, TreasuryFields } from "../lib/treasuryOperation";
import { treasurySummary } from "../lib/mobileTreasury";
import FundingTill from "./FundingTill";
import type { FundingOptions } from "../lib/fundingTill";

interface Entry { id: number; date: string; amount: number | null; reason: string; seller: string; employee?: string; type?: string; kind?: string; status?: string; payment_method?: string }
interface TreasuryData extends FundingOptions {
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
  return { amount: "", date: local, reason: "", bank: "", target: "", employee: "", method: "Espèces", category: "" };
}
const money = (value: number | null | undefined) => value == null ? "Non disponible" : `${value.toLocaleString("fr-FR")} FCFA`;
const indicators: Record<string, string> = { sales: "Ventes nettes", expenses: "Dépenses", receipts: "Recettes hors transferts", cash_in: "Mouvements entrants", cash_out: "Mouvements sortants", deposits: "Versements validés", withdrawals: "Retraits bancaires", advances: "Avances au personnel", expected_cash_sessions: "Soldes attendus des sessions de la période" };
const operationLabels: Record<string, string> = { ...labels, cash_movement_create: "Mouvement de caisse", till_close: "Fermeture de caisse" };
const movementLabels: Record<string, string> = { movement: "Mouvement", correction: "Correction", transfer: "Transfert", withdrawal: "Retrait bancaire", advance: "Avance", in: "Entrée", out: "Sortie" };
const cardStyle = "rounded-xl bg-white p-3 shadow-sm dark:bg-slate-900";
const tiles: { kinds: TreasuryAction[]; label: string; Icon: typeof Wallet; color: string }[] = [
  { kinds: ["deposit_create"], label: "Versement", Icon: Landmark, color: "bg-emerald-100 text-emerald-600 dark:bg-emerald-950" },
  { kinds: ["withdrawal_create"], label: "Retrait banque", Icon: Wallet, color: "bg-blue-100 text-blue-600 dark:bg-blue-950" },
  { kinds: ["cash_in"], label: "Entrée", Icon: ArrowDownLeft, color: "bg-teal-100 text-teal-600 dark:bg-teal-950" },
  { kinds: ["cash_out"], label: "Sortie", Icon: ArrowUpRight, color: "bg-orange-100 text-orange-600 dark:bg-orange-950" },
  { kinds: ["transfer_create"], label: "Transfert", Icon: ArrowLeftRight, color: "bg-violet-100 text-violet-600 dark:bg-violet-950" },
  { kinds: ["expense_create"], label: "Dépense", Icon: Receipt, color: "bg-rose-100 text-rose-600 dark:bg-rose-950" },
  { kinds: ["advance_create"], label: "Avance", Icon: HandCoins, color: "bg-sky-100 text-sky-600 dark:bg-sky-950" },
  { kinds: ["correction_in", "correction_out"], label: "Correction", Icon: PencilLine, color: "bg-amber-100 text-amber-600 dark:bg-amber-950" },
];

export default function TreasuryOperations({ mobile = false, token = "", period, sort = "desc", actions, onApplied, formAction, onFormActionChange }: {
  mobile?: boolean; token?: string; period?: { date_from: string; date_to: string }; sort?: "asc" | "desc";
  actions?: TreasuryAction[]; onApplied?: () => Promise<void>;
  formAction?: TreasuryAction; onFormActionChange?: (action?: TreasuryAction) => void;
}) {
  const [data, setData] = useState<TreasuryData | null>(null);
  const [operations, setOperations] = useState<Operation[]>([]);
  const [store, setStore] = useState("");
  const [action, setAction] = useState<TreasuryAction>(actions?.[0] ?? "cash_in");
  const [fields, setFields] = useState(fieldsNow);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [fundingId, setFundingId] = useState<number>();
  const [localForm, setLocalForm] = useState<TreasuryAction>();
  const pending = useRef<{ fingerprint: string; id: string; fundingId?: number } | null>(null);
  const client = useRef<AxiosInstance | null>(null);
  const generation = useRef(0);
  const form = useRef<HTMLElement | null>(null);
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
  const activeAction = mobile ? (onFormActionChange ? formAction : localForm) : action;
  const selected = activeAction && allowed.includes(activeAction) ? activeAction : allowed[0];
  const showForm = !mobile || Boolean(activeAction);
  const visibleTiles = tiles.filter((tile) => tile.kinds.some((kind) => allowed.includes(kind)));
  useEffect(() => {
    if (mobile && activeAction) form.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [mobile, activeAction, allowed.length]);
  function chooseAction(next?: TreasuryAction) {
    if (mobile && next && !showForm) setFields((current) => ({ ...current, date: fieldsNow().date }));
    if (next) setAction(next);
    if (mobile) {
      if (onFormActionChange) onFormActionChange(next);
      else setLocalForm(next);
    }
  }
  const dateTouched = useRef(false);
  const change = (key: keyof TreasuryFields, value: string) => { if (key === "date") dateTouched.current = true; setFields((current) => ({ ...current, [key]: value })); };
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!selected || busy) return;
    setBusy(true); setError(""); setMessage("");
    try {
      // A date left untouched keeps the form-load time; use "now" instead so
      // backoffice sorting matches the real moment of the operation.
      const effective = dateTouched.current ? fields : { ...fields, date: fieldsNow().date };
      // Identity of "the same operation": the auto-refreshed date is a display
      // artifact, not user intent — otherwise a retry minutes later would look
      // like a new operation and could debit the till twice.
      const fingerprint = JSON.stringify({ selected, fields: { ...effective, date: dateTouched.current ? effective.date : "auto" }, store: store || data?.installation_uid });
      if (pending.current?.fingerprint !== fingerprint) pending.current = { fingerprint, id: treasuryId(), fundingId };
      const operation = treasuryOperation(selected, effective, pending.current.id);
      if (selected === "cash_out" || (selected === "expense_create" && fields.method === "Espèces")) {
        operation.payload.cash_session_id = pending.current.fundingId;
      }
      if (mobile) {
        await client.current!.post("/operations", { ...operation, installation_uid: store || data?.installation_uid }, { headers: { Authorization: `Bearer ${token}` } });
        setMessage("Opération en attente de synchronisation avec le magasin.");
      } else {
        const paths: Record<string, string> = { deposit_create: "/bank/deposits", expense_create: "/accounting/expenses", cash_movement_create: "/cash-sessions/movements", withdrawal_create: "/treasury/withdrawals", transfer_create: "/treasury/transfers", advance_create: "/treasury/advances" };
        const result = await api.post(paths[operation.kind], operation.payload);
        setMessage(result.data?.funding_warning || "Opération enregistrée.");
      }
      pending.current = null;
      setFields((current) => {
        if (JSON.stringify(current) === JSON.stringify(fields)) { dateTouched.current = false; return fieldsNow(); }
        return current;
      });
      await load();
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
  const [closing, setClosing] = useState<number>();
  async function closeTill(till: { id: number; label: string }) {
    if (!mobile || busy || closing != null) return;
    if (!window.confirm(`Fermer la caisse de ${till.label} ? Elle sera clôturée non comptée : le montant attendu est enregistré sans recomptage physique, et tout écart restera visible dans le journal.`)) return;
    setClosing(till.id); setError(""); setMessage("");
    try {
      await client.current!.post("/operations", { remote_id: treasuryId(), kind: "till_close", payload: { session_id: till.id }, installation_uid: store || data?.installation_uid }, { headers: { Authorization: `Bearer ${token}` } });
      setMessage("Fermeture envoyée — appliquée dès la prochaine synchronisation du magasin.");
      await load();
    } catch (error) { setError(apiErrorMessage(error)); }
    finally { setClosing(undefined); }
  }
  const needBank = selected === "deposit_create" || selected === "withdrawal_create" || (["expense_create", "advance_create"].includes(selected) && fields.method === "Banque");
  return <section className={mobile ? "space-y-3" : "card space-y-4 p-4"}>
    <h2 className="font-bold">{mobile ? "Trésorerie" : "Opérations de trésorerie"}</h2>
    {mobile && data && <div aria-label="Synthèse de trésorerie" className="grid grid-cols-2 gap-3">
      {treasurySummary(data.totals, data.banks, data.permissions).map((card) => <div key={card.key} className={cardStyle}>
        <p className="text-xs text-slate-500 dark:text-slate-400">{card.label}</p>
        <p className="break-words text-lg font-semibold tabular-nums">{card.value?.toLocaleString("fr-FR")}</p>
        <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">FCFA{card.detail && ` · ${card.detail}`}</p>
      </div>)}
    </div>}
    {mobile && data?.stores && data.stores.length > 1 && <label className="block text-sm">Magasin<select className="input" value={store || data.installation_uid} onChange={(event) => { setStore(event.target.value); pending.current = null; }}>
      {data.stores.map((row) => <option key={row.uid} value={row.uid}>{row.label}</option>)}
    </select></label>}
    {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
    {message && <p role="status" className="text-sm text-emerald-700">{message}</p>}
    {mobile && data?.available === false && <p className="text-sm text-amber-700">Le magasin doit être mis à jour et synchronisé pour ces opérations.</p>}
    {mobile && data && can("caisse_fermer") && (data.funding_sessions?.length ?? 0) > 0 && <section className={cardStyle}>
      <h3 className="mb-2 text-sm font-semibold">Caisses ouvertes</h3>
      <ul className="space-y-2 text-sm">{data.funding_sessions!.map((till) => <li key={till.id} className="flex items-center justify-between gap-3 rounded border p-2">
        <div><p className="font-medium">{till.label}</p>{till.expected_cash != null && <p className="text-xs text-slate-500 dark:text-slate-400">Attendu : {money(till.expected_cash)}</p>}</div>
        <button type="button" className="btn-ghost shrink-0 text-red-600" disabled={closing === till.id || !data.available} onClick={() => void closeTill(till)}>{closing === till.id ? "Envoi…" : "Fermer"}</button>
      </li>)}</ul>
      <p className="mt-2 text-xs text-slate-500">La caisse est clôturée non comptée — le vendeur devra compter et justifier tout écart à la reprise.</p>
    </section>}
    {mobile && allowed.length > 0 && <section aria-label="Choisir une opération" className="scroll-mt-20 overflow-hidden rounded-2xl bg-white shadow-sm dark:bg-slate-900">
      <div className="grid grid-cols-3 gap-px bg-slate-200 dark:bg-slate-700">{visibleTiles.map(({ kinds, label, Icon, color }) => {
        const kind = kinds.find((candidate) => allowed.includes(candidate));
        return kind ? <button key={label} type="button" onClick={() => chooseAction(kind)} aria-pressed={showForm && kinds.includes(selected)} className="flex aspect-square flex-col items-center justify-center gap-2 bg-white p-2 transition hover:bg-slate-50 dark:bg-slate-900 dark:hover:bg-slate-800">
          <span className={`flex h-12 w-12 items-center justify-center rounded-xl ${color}`}><Icon size={24} /></span>
          <span className="text-xs font-medium text-slate-700 dark:text-slate-300">{label}</span>
        </button> : null;
      })}{Array.from({ length: (3 - visibleTiles.length % 3) % 3 }, (_, index) => <div key={`empty-${index}`} aria-hidden="true" className="bg-white dark:bg-slate-900" />)}</div>
    </section>}
    {allowed.length > 0 && showForm && <section ref={form} className={mobile ? `scroll-mt-20 ${cardStyle}` : undefined}>
      {mobile && <div className="mb-3 flex items-start justify-between gap-3"><h3 className="font-semibold">{labels[selected]}</h3><button type="button" className="btn-ghost shrink-0" onClick={() => chooseAction()}>Fermer</button></div>}
      <form onSubmit={(event) => void submit(event)} className="grid gap-3 sm:grid-cols-2">
      <label className="text-sm">Opération<select className="input" value={selected} onChange={(event) => chooseAction(event.target.value as TreasuryAction)}>{allowed.map((kind) => <option key={kind} value={kind}>{labels[kind]}</option>)}</select></label>
      <label className="text-sm">Montant<input className="input" required type="number" min="0.01" step="0.01" value={fields.amount} onChange={(event) => change("amount", event.target.value)} /></label>
      <label className="text-sm">Date et heure<input className="input" required type="datetime-local" value={fields.date} onChange={(event) => change("date", event.target.value)} /></label>
      <label className="text-sm">Motif obligatoire<input className="input" required maxLength={1000} value={fields.reason} onChange={(event) => change("reason", event.target.value)} /></label>
      {selected === "expense_create" && <label className="text-sm">Catégorie<input className="input" maxLength={100} placeholder="Loyer, salaires, fournitures… (Divers si vide)" value={fields.category} onChange={(event) => change("category", event.target.value)} /></label>}
      {["expense_create", "advance_create"].includes(selected) ? <label className="text-sm">Mode<select className="input" value={fields.method} onChange={(event) => change("method", event.target.value)}><option>Espèces</option><option>Banque</option></select></label> : <p className="self-center text-sm">Mode : espèces</p>}
      {needBank && <label className="text-sm">Compte bancaire<select className="input" required value={fields.bank} onChange={(event) => change("bank", event.target.value)}><option value="">Choisir</option>{data?.banks.map((row) => <option key={row.id} value={row.id}>{row.label}</option>)}</select></label>}
      {(selected === "cash_out" || (selected === "expense_create" && fields.method === "Espèces")) && <FundingTill key={`${store}:${selected}`} options={data ?? {}} amount={Number(fields.amount)} onChange={setFundingId} onManualChange={() => { pending.current = null; }} />}
      {selected === "transfer_create" && <label className="text-sm">Caisse destinataire<select className="input" required value={fields.target} onChange={(event) => change("target", event.target.value)}><option value="">Choisir une autre caisse ouverte</option>{data?.sessions.map((row) => <option key={row.id} value={row.id}>{row.label} · #{row.id}</option>)}</select></label>}
      {selected === "advance_create" && <label className="text-sm">Travailleur<select className="input" required value={fields.employee} onChange={(event) => change("employee", event.target.value)}><option value="">Choisir</option>{data?.employees.map((row) => <option key={row.id} value={row.id}>{row.label}</option>)}</select></label>}
      <p className="text-xs text-slate-500">Responsable : compte connecté. Les avances sont enregistrées sans retenue automatique sur la paie.</p>
      <button className="btn-primary" disabled={busy || (mobile && !data?.available)}>{busy ? "Enregistrement…" : mobile ? "Envoyer au magasin" : "Enregistrer"}</button>
    </form></section>}
    <button className="btn-ghost" onClick={() => void load().catch((error) => setError(apiErrorMessage(error)))}>Actualiser les opérations</button>
    {mobile && <section className={cardStyle}><h3 className="mb-2 text-sm font-semibold">Suivi des opérations</h3><ul className="space-y-2 text-sm">{operations.map((row) => <li key={row.id} className="rounded border p-2">{operationLabels[row.kind] ?? row.kind} · {({ pending: "En attente", applied: "Appliquée", rejected: "Refusée" } as Record<string, string>)[row.status] ?? row.status}<p>{row.detail}</p></li>)}</ul>{operations.length === 0 && <p className="text-sm text-slate-500">Aucune opération envoyée.</p>}</section>}
    {data && <>
      {mobile && <section className={cardStyle}><h3 className="mb-2 text-sm font-semibold">Rapport de la période</h3><dl className="space-y-2 text-sm">{Object.entries(data.totals).map(([key, value]) => <div key={key} className="flex items-start justify-between gap-3"><dt className="text-slate-500 dark:text-slate-400">{indicators[key] || key}</dt><dd className="shrink-0 font-medium tabular-nums">{money(value)}</dd></div>)}</dl></section>}
      {data.banks.map((row) => mobile ? <section key={row.id} className={cardStyle}><h3 className="mb-2 text-sm font-semibold">{row.label}</h3><dl className="space-y-2 text-sm">{([{ label: "Solde actuel", value: row.balance }, ...(row.closing != null ? [{ label: "Début de période", value: row.opening }, { label: "Fin de période", value: row.closing }] : [])]).map(({ label, value }) => <div key={label} className="flex items-start justify-between gap-3"><dt className="text-slate-500 dark:text-slate-400">{label}</dt><dd className="shrink-0 font-medium tabular-nums">{money(value)}</dd></div>)}</dl></section> : <p key={row.id} className="text-sm">{row.label} · Solde actuel : {money(row.balance)}{row.closing != null && <> · Début de période : {money(row.opening)} · Fin de période : {money(row.closing)}</>}</p>)}
      {([['movements', 'Mouvements de caisse'], ['deposits', 'Versements'], ['withdrawals', 'Retraits bancaires'], ['advances', 'Avances au personnel']] as const).map(([key, label]) => <details key={key} className={mobile ? cardStyle : undefined}><summary className="cursor-pointer text-sm font-semibold">{label} ({data[key].length})</summary><ul className="space-y-2 py-2 text-sm">{data[key].map((row) => <li key={row.id} className="rounded border p-2">{mobile ? <><div className="flex items-start justify-between gap-3"><span>{new Date(row.date).toLocaleString('fr-FR')}</span><span className="shrink-0 font-medium tabular-nums">{money(row.amount)}</span></div><p>{movementLabels[row.kind ?? ''] ?? ''} {movementLabels[row.type ?? ''] ?? ''}</p></> : <>{new Date(row.date).toLocaleString('fr-FR')} · {movementLabels[row.kind ?? ''] ?? ''} {movementLabels[row.type ?? ''] ?? ''} · {money(row.amount)}</>}<p>{row.employee ? `${row.employee} · ` : ''}{row.reason} · {row.seller} · {row.payment_method} {row.status}</p></li>)}</ul>{mobile && data[key].length === 0 && <p className="mt-2 text-sm text-slate-500">Aucune opération sur la période.</p>}</details>)}
      {mobile && can("rapports_exporter") && <div className="flex gap-2"><button className="btn-ghost" onClick={() => void exportReport("pdf")}>Exporter PDF</button><button className="btn-ghost" onClick={() => void exportReport("xls")}>Exporter Excel</button></div>}
    </>}
  </section>;
}
