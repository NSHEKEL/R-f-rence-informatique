import { apiErrorMessage } from "../lib/apiErrors";
import { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import { Link } from "react-router-dom";
import { CheckCircle2, Lock, Printer, ShoppingCart, Unlock, Wallet } from "lucide-react";
import api, { formatXOF, getServerUrl } from "../api/client";
import { flushReceipts, receiptEntries } from "../lib/receiptQueue";
import { durableReceiptStorage } from "../lib/receiptStorage";
import type { CashMovement, CashSession, CashSessionDetail, ReceiptFormat } from "../types";
import TreasuryOperations from "../components/TreasuryOperations";
import FundingTill from "../components/FundingTill";
import CashTicket, { type CashTicketKind } from "../components/CashTicket";
import ZReport, { type ZReportData } from "../components/ZReport";
import Modal from "../components/Modal";
import AutomaticDocumentPrint from "../components/AutomaticDocumentPrint";
import CashExpenses from "../components/CashExpenses";
import CashProductMovements from "../components/CashProductMovements";
import GlobalCash from "../components/GlobalCash";
import { enterFullscreen, leaveFullscreen } from "../lib/fullscreen";
import { useAuth } from "../context/AuthContext";
import { useTill } from "../context/TillContext";
import { useCompany } from "../context/CompanyContext";
import { useSyncVersion } from "../context/SyncContext";

/**
 * Till screen: manage the cashier's active session, including previous days.
 * Selling happens on the dedicated POS screen.
 */
export default function Caisse() {
  const { user, isAdmin, can, logout, recoveryWarning } = useAuth();
  const canBalances = can("soldes_consulter");
  const canClosures = can("clotures_consulter");
  const canZ = canBalances && (canClosures || can("caisse_z"));
  const canEntry = can("caisse_operations") || can("recette_enregistrer");
  const canExit = can("caisse_operations");
  const canFundOthers = Boolean(user && user.role !== "vendeur");
  const { today, loading: tillLoading, refresh: refreshTill, readError: tillReadError } = useTill();
  const canReceive = Boolean(today && !today.closed_at && canEntry);
  const canDisburse = canExit && Boolean(canFundOthers || (today && !today.closed_at));
  const { company, printing } = useCompany();
  const version = useSyncVersion();

  const [history, setHistory] = useState<CashSession[]>([]);
  const [openingBalance, setOpeningBalance] = useState("0");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [fundingNotice, setFundingNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const [movements, setMovements] = useState<CashMovement[]>([]);
  const [movementsStatus, setMovementsStatus] = useState<"loading" | "ready" | "unavailable">("ready");
  const loadGeneration = useRef(0);
  const [movementType, setMovementType] = useState<"in" | "out">("in");
  const [movementAmount, setMovementAmount] = useState("");
  const [movementReason, setMovementReason] = useState("");
  const [fundingId, setFundingId] = useState<number>();
  const [fundingRevision, setFundingRevision] = useState(0);
  const movementOperation = movementType === "in"
    ? (canReceive ? "in" : canDisburse ? "out" : undefined)
    : (canDisburse ? "out" : canReceive ? "in" : undefined);

  useEffect(() => {
    if (!canReceive && !canDisburse) {
      setMovementType("in");
      setMovementAmount("");
      setMovementReason("");
      setFundingId(undefined);
      setFundingNotice("");
    } else if (!canReceive) setMovementType("out");
    else if (!canDisburse) setMovementType("in");
  }, [canReceive, canDisburse]);

  const [closeOpen, setCloseOpen] = useState(false);
  const [closeSessionId, setCloseSessionId] = useState<number | null>(null);
  const [countedBalance, setCountedBalance] = useState("0");
  const [closeNote, setCloseNote] = useState("");
  const [keptBalance, setKeptBalance] = useState("0");
  const [closedChoice, setClosedChoice] = useState(false);

  const [printJob, setPrintJob] = useState<
    { session: CashSessionDetail; kind: CashTicketKind } | { report: ZReportData }
  | null>(null);
  const format: ReceiptFormat = printing.receipt.width;

  const load = useCallback(async () => {
    const generation = ++loadGeneration.current;
    const session = { data: today };
    const sessions = canClosures ? await api.get<CashSession[]>("/cash-sessions", { params: { limit: 15 } }) : { data: [] };
    if (generation !== loadGeneration.current) return;
    setHistory(sessions.data);
    setMovements([]);
    setMovementsStatus("loading");
      try {
        const [own, recorded] = await Promise.all([
          session.data ? api.get<CashMovement[]>(`/cash-sessions/${session.data.id}/movements`) : Promise.resolve({ data: [] }),
          api.get<CashMovement[]>("/cash-sessions/recorded-movements", { params: { date_from: session.data?.business_day || undefined } }),
        ]);
        if (generation !== loadGeneration.current) return;
        const rows = new Map<number, CashMovement>();
        [...own.data, ...recorded.data].forEach((row) => rows.set(row.id, row));
        setMovements([...rows.values()].sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id));
        setMovementsStatus("ready");
      } catch {
        if (generation === loadGeneration.current) setMovementsStatus("unavailable");
      }
  }, [canClosures, today]);

  useEffect(() => {
    load().catch(() => setError("Impossible de charger la caisse"));
  }, [load, version]);

  const showTicket = useCallback(
    (session: CashSessionDetail, kind: CashTicketKind, auto: boolean) => {
      if (!canBalances || (kind === "close" && !canZ) || (auto && company?.auto_print_cash === false)) return false;
      setPrintJob({ session, kind });
      return true;
    },
    [company?.auto_print_cash, canBalances, canZ]
  );

  async function addMovement() {
    if (!movementOperation || saving) return;
    setSaving(true);
    setError("");
    try {
      const result = await api.post("/cash-sessions/movements", {
        type: movementOperation, amount: Number(movementAmount), reason: movementReason,
        cash_session_id: movementOperation === "out" ? fundingId : undefined,
      });
      setFundingNotice(result.data?.funding_warning || "");
      setMovementAmount("");
      setMovementReason("");
      setFundingId(undefined);
      setFundingRevision((current) => current + 1);
      await load();
      await refreshTill();
    } catch (err) {
      if (axios.isAxiosError(err)) setError(apiErrorMessage(err.response?.data?.detail, "Opération impossible"));
    } finally {
      setSaving(false);
    }
  }

  async function openTill() {
    if (tillLoading) return;
    if (printJob) return;
    if (recoveryWarning) { setError(recoveryWarning); return; }
    if (tillReadError) { setError(tillReadError); return; }
    setSaving(true);
    setError("");
    try {
      const res = await api.post<CashSessionDetail>("/cash-sessions/open", {
        opening_balance: Number(openingBalance) || 0,
        note,
      });
      setNote("");
      setOpeningBalance("0");
      sessionStorage.removeItem("ri_till_closed");
      await load();
      await refreshTill();
      // The counter works better without the desktop around it; the header
      // button leaves full screen again.
      if (!isAdmin) await enterFullscreen();
      showTicket(res.data, "open", true);
    } catch (err) {
      await load().catch(() => {});
      await refreshTill().catch(() => {});
      if (axios.isAxiosError(err)) {
        setError(apiErrorMessage(err.response?.data, err.message || "Impossible d'ouvrir la caisse") + (err.response?.status ? ` (HTTP ${err.response.status})` : ""));
      } else {
        setError(err instanceof Error ? err.message : "Impossible d'ouvrir la caisse");
      }
    } finally {
      setSaving(false);
    }
  }

  async function closeTill() {
    if (recoveryWarning) { setError(recoveryWarning); return; }
    if (closeSessionId == null) { setError("Actualisez la caisse avant de confirmer sa clôture."); return; }
    if (printJob) { setError("Attendez la fin de l'impression avant de fermer la caisse."); return; }
    setSaving(true);
    setError("");
    try {
      await flushReceipts().catch(() => {});
      if ((await receiptEntries(durableReceiptStorage())).some((entry) => JSON.parse(entry.scope)[0] === getServerUrl() && entry.payload.cash_session_id === closeSessionId && ["pending", "refused"].includes(entry.state))) {
        setError("Clôture différée : des tickets de cette caisse restent à transmettre ou à rapprocher dans Paramètres.");
        return;
      }
      const res = await api.post<CashSessionDetail>("/cash-sessions/close", {
        cash_session_id: closeSessionId,
        closing_balance: Number(countedBalance) || 0,
        kept_balance: Number(keptBalance) || 0,
        note: closeNote,
      });
      setCloseOpen(false);
      setCloseNote("");
      sessionStorage.setItem("ri_till_closed", "1");
      await refreshTill();
      await leaveFullscreen();
      setClosedChoice(true);
      showTicket(res.data, "close", true);
    } catch (err) {
      if (axios.isAxiosError(err)) {
        setError(apiErrorMessage(err.response?.data?.detail, "Impossible de fermer la caisse"));
      } else {
        setError("Clôture non confirmée : vérifiez la file de tickets dans Paramètres. Originaux conservés.");
      }
    } finally {
      setSaving(false);
    }
  }

  async function showZ(sessionId: number) {
    if (printJob) return;
    setError("");
    try {
      const res = await api.get<ZReportData>(`/cash-sessions/${sessionId}/z`);
      setPrintJob({ report: res.data });
    } catch (err) {
      if (axios.isAxiosError(err)) {
        setError(apiErrorMessage(err.response?.data?.detail, "État Z indisponible"));
      } else {
        setError(err instanceof Error ? `État Z indisponible : ${err.message}` : "État Z indisponible");
      }
    }
  }

  const closed = Boolean(today?.closed_at);
  const countedDifference =
    (Number(countedBalance) || 0) - (today?.expected_cash ?? 0);

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <div>
        <h1 className="text-xl font-bold text-slate-900">Ma caisse</h1>
        <p className="text-sm text-slate-500">
          Ouvrez votre caisse avant de vendre, puis clôturez-la en fin de journée.
        </p>
      </div>

      {error && (
        <div className="rounded-xl bg-red-50 px-4 py-3 text-sm font-medium text-red-600">
          {error}
        </div>
      )}

      {isAdmin && <GlobalCash />}

      {Boolean(today?.data_warnings?.length) && <div role="alert" className="rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-900"><p className="font-semibold">Données de caisse à vérifier — originaux conservés</p><ul className="list-inside list-disc">{today!.data_warnings!.map((warning) => <li key={warning}>{warning}</li>)}</ul></div>}

      {!today && (
        <div className="card space-y-4 p-6">
          <div className="flex items-center gap-3">
            <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-amber-50 text-amber-600">
              <Wallet size={20} />
            </span>
            <div>
              <p className="text-sm font-bold text-slate-900">
                Caisse non ouverte aujourd'hui
              </p>
              <p className="text-xs text-slate-500">
                Saisissez le fonds de caisse pour commencer la journée.
              </p>
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="label">Fonds de caisse initial (FCFA)</label>
              <input
                autoFocus
                className="input"
                type="number"
                min="0"
                value={openingBalance}
                onChange={(e) => setOpeningBalance(e.target.value)}
              />
            </div>
            <div>
              <label className="label">Note (facultatif)</label>
              <input
                className="input"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Ex. billets remis par le gérant"
              />
            </div>
          </div>
          <button
            className="btn-primary w-full py-3 text-base sm:w-auto"
            onClick={openTill}
            disabled={saving || tillLoading || Boolean(tillReadError)}
          >
            <Unlock size={16} />
            {saving ? "Ouverture..." : "Ouvrir ma caisse"}
          </button>
        </div>
      )}

      {today && (
        <div className="card space-y-5 p-6">
          <div className="flex flex-wrap items-center gap-3">
            <span
              className={`flex h-11 w-11 items-center justify-center rounded-xl ${
                closed
                  ? "bg-slate-100 text-slate-500"
                  : "bg-emerald-50 text-emerald-600"
              }`}
            >
              {closed ? <Lock size={20} /> : <CheckCircle2 size={20} />}
            </span>
            <div>
              <p className="text-sm font-bold text-slate-900">
                {closed ? "Caisse fermée pour aujourd'hui" : `Caisse ouverte depuis le ${today.business_day}`}
              </p>
              <p className="text-xs text-slate-500">
                {today.opened_by?.name ?? user?.name} · journée{" "}
                {today.business_day}
              </p>
            </div>
            <div className="ml-auto flex flex-wrap gap-2">
              {canBalances && <button
                className="btn-ghost"
                disabled={!!printJob}
                onClick={() => showTicket(today, "open", false)}
              >
                <Printer size={16} /> Ticket d'ouverture
              </button>}
              {canZ && <button className="btn-ghost" disabled={!!printJob} onClick={() => showZ(today.id)}>
                <Printer size={16} /> État Z
              </button>}
              {closed && canZ && (
                <button
                  className="btn-ghost"
                  onClick={() => showTicket(today, "close", false)}
                  disabled={!!printJob}
                >
                  <Printer size={16} /> Ticket de fermeture
                </button>
              )}
              {!closed && (
                <>
                  {can("caisse_fermer") && (
                    <button
                      className="btn-ghost"
                      disabled={Boolean(recoveryWarning)}
                      onClick={() => {
                        setCloseSessionId(today.id);
                        setCountedBalance(today.expected_cash == null ? "" : String(today.expected_cash));
                        setCloseNote("");
                        setCloseOpen(true);
                      }}
                    >
                      <Lock size={16} /> Fermer ma caisse
                    </button>
                  )}
                  <Link className="btn-primary" to="/ventes/nouvelle">
                    <ShoppingCart size={16} /> Aller à la vente
                  </Link>
                </>
              )}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            {[
              ["Fonds d'ouverture", formatXOF(today.opening_balance)],
              ["Ventes espèces", formatXOF(today.cash_sales)],
              [today.mobile_money_to_cash ? "Ventes Mobile Money (converti en espèces)" : "Ventes Mobile Money", formatXOF(today.payment_groups?.mobile_money ?? 0)],
              ["Ventes bancaires", formatXOF(today.payment_groups?.bank ?? 0)],
              ["Crédit (non encaissé)", formatXOF(today.payment_groups?.credit ?? 0)],
              ["Autres moyens", formatXOF(today.payment_groups?.other ?? 0)],
              ["Ventes brutes", formatXOF(today.total_sales ?? (today.cash_sales ?? 0) + (today.other_sales ?? 0))],
              ["Retours / remboursements (tous modes)", formatXOF(today.refunds_total ?? today.cash_refunds)],
              ["Ventes nettes après retours", formatXOF(today.net_sales ?? (today.cash_sales ?? 0) + (today.other_sales ?? 0) - (today.cash_refunds ?? 0))],
              ["Dépenses espèces", formatXOF(today.cash_expenses)],
              ["Recettes de caisse", formatXOF(today.entries_total)],
              ["Sorties de caisse", formatXOF(today.exits_total)],
              ["Règlements espèces nets", formatXOF(today.cash_settlements)],
              ["Remboursements espèces", formatXOF(today.cash_refunds)],
              ["Montant remis au patron", formatXOF(today.remitted_amount)],
              ["Montant restant en caisse", formatXOF(today.kept_balance)],
              [
                closed ? "Solde compté" : "Solde attendu",
                formatXOF(
                  closed ? today.closing_balance : today.expected_cash
                ),
              ],
            ].map(([label, value]) => (
              <div key={label} className="rounded-xl bg-slate-50 p-4">
                <p className="text-xs text-slate-400">{label}</p>
                <p className="text-base font-extrabold text-slate-800">
                  {value}
                </p>
              </div>
            ))}
          </div>

          {canBalances && <div className="mt-4">
            <h3 className="mb-2 text-sm font-bold text-slate-900">
              Ventes de la session
            </h3>
            {(today.sales ?? []).length === 0 ? (
              <p className="text-xs text-slate-400">
                Aucune vente enregistrée dans cette session.
              </p>
            ) : (
              <div className="max-h-64 overflow-y-auto rounded-xl border border-slate-100">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-white">
                    <tr className="text-left text-xs uppercase text-slate-400">
                      <th className="py-2 pl-3">Réf.</th>
                      <th>Heure</th>
                      <th>Paiement</th>
                      <th className="text-right">Total</th>
                      <th className="pr-3 text-right">Encaissé</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(today.sales ?? []).map((s) => (
                      <tr key={s.id} className="border-t border-slate-100">
                        <td className="py-2 pl-3 font-medium text-slate-700">
                          {s.reference}
                        </td>
                        <td className="text-slate-500">
                          {s.date
                            ? new Date(s.date).toLocaleTimeString("fr-FR", {
                                hour: "2-digit",
                                minute: "2-digit",
                              })
                            : "—"}
                        </td>
                        <td className="text-slate-500">{s.payment_method}</td>
                        <td className="text-right font-semibold text-slate-800">
                          {formatXOF(s.total)}
                        </td>
                        <td className="pr-3 text-right text-emerald-700">
                          {formatXOF(s.paid_amount)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>}

          {!canBalances && <p className="mt-4 text-sm text-slate-500">Les soldes ne sont pas accessibles avec vos droits.</p>}
          {canBalances && <section className="space-y-2"><h3 className="text-sm font-bold text-slate-900">Dépenses de la session</h3><CashExpenses items={today.expenses ?? []} /><p className="text-xs text-slate-500">Les ventes nettes déduisent tous les retours. Le solde attendu correspond aux espèces : fonds, ventes et règlements espèces, recettes, moins remboursements espèces, dépenses espèces, sorties et versements validés. Les dépenses sans mode de paiement restent à qualifier.</p></section>}
          {closed && today.difference != null && (
            <p
              className={`rounded-xl px-4 py-3 text-sm font-semibold ${
                Math.abs(today.difference ?? 0) < 1
                  ? "bg-emerald-50 text-emerald-700"
                  : "bg-amber-50 text-amber-700"
              }`}
            >
              {Math.abs(today.difference ?? 0) < 1
                ? "Caisse conforme"
                : `Écart : ${formatXOF(today.difference ?? 0)}`}
            </p>
          )}

          {!closed && (
            <p className="rounded-xl bg-slate-50 px-4 py-3 text-xs text-slate-500">
              La fermeture se fait une seule fois par jour, en fin de journée.
            </p>
          )}
        </div>
      )}

      {(today || (canFundOthers && canExit) || movements.length > 0) && <div className="card space-y-4 p-5">
        <h2 className="text-sm font-bold text-slate-900">Recettes et sorties de caisse</h2>
        {fundingNotice && <p role="status" className="text-sm text-amber-700">{fundingNotice}</p>}
        {movementOperation && <form className="grid gap-3 sm:grid-cols-4" onSubmit={(e) => { e.preventDefault(); void addMovement(); }}>
          <div><label className="label">Opération</label><select className="input" value={movementOperation} onChange={(e) => setMovementType(e.target.value as "in" | "out")}>
            {canReceive && <option value="in">Recette</option>}
            {canDisburse && <option value="out">Sortie</option>}
          </select></div>
          <div><label className="label">Montant</label><input className="input" type="number" min="0.01" step="0.01" required value={movementAmount} onChange={(e) => setMovementAmount(e.target.value)} /></div>
          {movementOperation === "out" && <FundingTill key={fundingRevision} amount={Number(movementAmount)} onChange={setFundingId} />}
          <div><label className="label">Motif obligatoire</label><input className="input" maxLength={1000} required value={movementReason} onChange={(e) => setMovementReason(e.target.value)} /></div>
          <button className="btn-primary self-end" disabled={saving || !movementReason.trim()}>Enregistrer</button>
        </form>}
        {movementsStatus === "loading" ? <p role="status" className="py-3 text-sm text-slate-500">Chargement des mouvements…</p> : movementsStatus === "unavailable" ? <p role="alert" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">Mouvements indisponibles sur ce poste. Reconnectez-vous pour les charger.</p> : <div className="overflow-x-auto"><table className="w-full text-sm">
          <thead><tr className="border-b text-left"><th className="py-2">Date</th><th>Opération</th><th>Motif</th><th>Caisse</th><th>Poste</th><th className="text-right">Montant</th></tr></thead>
          <tbody>{movements.map((m) => <tr key={m.id} className="border-b border-slate-100">
            <td className="py-2">{new Date(m.created_at).toLocaleString("fr-FR")}</td><td>{m.kind === "correction" ? "Correction · " : m.kind === "transfer" ? "Transfert · " : m.kind === "withdrawal" ? "Retrait bancaire · " : m.kind === "advance" ? "Avance · " : ""}{m.type === "in" ? "Entrée" : "Sortie"}</td><td>{m.reason}</td><td>{m.till_label || "—"}</td><td>{m.workstation || "—"}</td><td className="text-right">{formatXOF(m.amount)}</td>
          </tr>)}</tbody>
        </table>{movements.length === 0 && <p className="py-3 text-sm text-slate-500">Aucun mouvement de caisse.</p>}</div>}
      </div>}

      {today && <CashProductMovements session={today} history={history} version={version} />}
      {(today || canFundOthers) && <TreasuryOperations actions={today ? ["expense_create", "correction_in", "correction_out", "transfer_create"] : ["expense_create"]} onApplied={async () => { await refreshTill(); await load(); }} />}

      {canClosures && <div className="card p-5">
        <h2 className="mb-3 text-sm font-bold text-slate-900">
          Dernières caisses
        </h2>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase text-slate-400">
                <th className="py-2">Journée</th>
                <th>Caissier</th>
                <th className="text-right">Fonds</th>
                <th className="text-right">Solde compté</th>
                <th className="text-right">Écart</th>
                <th>État</th>
              </tr>
            </thead>
            <tbody>
              {history.map((s) => (
                <tr key={s.id} className="border-t border-slate-100">
                  <td className="py-2.5 font-medium text-slate-700">
                    {s.business_day ||
                      new Date(s.opened_at).toLocaleDateString("fr-FR")}
                  </td>
                  <td className="text-slate-600">{s.opened_by?.name ?? "—"}</td>
                  <td className="text-right">{formatXOF(s.opening_balance)}</td>
                  <td className="text-right">
                    {s.closing_balance === null
                      ? "—"
                      : formatXOF(s.closing_balance)}
                  </td>
                  <td className="text-right">
                    {s.difference === null ? "—" : formatXOF(s.difference)}
                  </td>
                  <td>
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                        s.closed_at
                          ? "bg-slate-100 text-slate-600"
                          : "bg-emerald-50 text-emerald-700"
                      }`}
                    >
                      {s.closed_at ? "Fermée" : "Ouverte"}
                    </span>
                    {canZ && <button
                      className="ml-2 text-xs font-semibold text-brand-600 underline"
                      onClick={() => showZ(s.id)}
                    >
                      État Z
                    </button>}
                    {isAdmin && s.closed_at && (
                      <button
                        className="ml-2 text-xs font-semibold text-amber-600 underline"
                        onClick={async () => {
                          try {
                            await api.post(`/cash-sessions/${s.id}/reopen`);
                            await load();
                            await refreshTill();
                          } catch (err) {
                            if (axios.isAxiosError(err)) {
                              setError(
                                apiErrorMessage(err.response?.data?.detail, "Réouverture impossible")
                              );
                            }
                          }
                        }}
                      >
                        Rouvrir
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {history.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-6 text-center text-slate-400">
                    Aucune caisse enregistrée.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>}

      <Modal
        open={closeOpen}
        onClose={() => setCloseOpen(false)}
        title="Fermeture de caisse"
        footer={
          <div className="flex w-full justify-end gap-3">
            <button className="btn-ghost" onClick={() => setCloseOpen(false)}>
              Annuler
            </button>
            <button
              className="btn-primary"
              onClick={closeTill}
              disabled={saving || Boolean(recoveryWarning)}
            >
              <Lock size={16} /> Fermer ma caisse
            </button>
          </div>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-3 gap-3">
            {[
              ["Fonds d'ouverture", formatXOF(today?.opening_balance)],
              ["Ventes espèces", formatXOF(today?.cash_sales)],
              [today?.mobile_money_to_cash ? "Ventes Mobile Money (converti en espèces)" : "Ventes Mobile Money", formatXOF(today?.payment_groups?.mobile_money ?? 0)],
              ["Ventes bancaires", formatXOF(today?.payment_groups?.bank ?? 0)],
              ["Total général des ventes", formatXOF(today?.total_sales)],
              ["Crédit (non encaissé)", formatXOF(today?.payment_groups?.credit ?? 0)],
              ["Autres moyens", formatXOF(today?.payment_groups?.other ?? 0)],
              ["Solde attendu", formatXOF(today?.expected_cash)],
              ["Dépenses (tous modes)", formatXOF(today?.expenses_total)],
              ["Retours / remboursements", formatXOF(today?.refunds_total)],
              ["Apports", formatXOF(today?.entries_total)],
              ["Retraits / remises déjà effectuées", formatXOF(today?.exits_total)],
            ].map(([label, value]) => (
              <div key={label} className="rounded-xl bg-slate-50 p-3">
                <p className="text-xs text-slate-400">{label}</p>
                <p className="text-sm font-bold text-slate-800">{value}</p>
              </div>
            ))}
          </div>
          <div>
            <p className="text-xs">Solde physique avant remise au patron. {today?.mobile_money_to_cash ? "Les flux Mobile Money sont convertis en espèces ; les ventes ne sont pas recomptées." : "Les paiements électroniques restent séparés."}</p>
            <label className="label">Montant compté en caisse (FCFA)</label>
            <input
              autoFocus
              className="input"
              type="number"
              min="0"
              value={countedBalance}
              onChange={(e) => setCountedBalance(e.target.value)}
            />
          </div>
          <div>
            <label className="label">Montant laissé en caisse (FCFA)</label>
            <input className="input" type="number" min="0" max={Number(countedBalance) || 0} value={keptBalance} onChange={(e) => setKeptBalance(e.target.value)} />
            <p className="text-sm">À remettre au patron : {formatXOF((Number(countedBalance) || 0) - (Number(keptBalance) || 0))}</p>
          </div>
          <div>
            <label className="label">
              Note {!canBalances ? "(obligatoire)" : Math.abs(countedDifference) >= 1 ? "(obligatoire : justification de l'écart)" : "(facultatif)"}
            </label>
            <input
              className="input"
              value={closeNote}
              onChange={(e) => setCloseNote(e.target.value)}
              placeholder="Ex. fonds remis par le gérant"
            />
          </div>
          {canBalances && <p
            className={`rounded-xl px-4 py-3 text-sm font-semibold ${
              Math.abs(countedDifference) < 1
                ? "bg-emerald-50 text-emerald-700"
                : "bg-amber-50 text-amber-700"
            }`}
          >
            {Math.abs(countedDifference) < 1
              ? "Caisse conforme"
              : `Écart : ${formatXOF(countedDifference)}`}
          </p>}
        </div>
      </Modal>

      <Modal open={closedChoice} onClose={() => { if (!printJob) setClosedChoice(false); }} title="Caisse clôturée" footer={<>
        <button className="btn-secondary" disabled={Boolean(printJob)} onClick={() => setClosedChoice(false)}>Rester connecté</button>
        <button className="btn-primary" disabled={Boolean(printJob)} onClick={logout}>Se déconnecter</button>
      </>}>
        <p>Votre caisse est fermée. Ouvrez une nouvelle caisse avant toute vente.</p>
        {printJob && <p>Impression du ticket en cours…</p>}
        {error && <p role="alert" className="text-red-600">{error}</p>}
      </Modal>
      {printJob && <AutomaticDocumentPrint config={printing.receipt} onDone={(message) => {
        setPrintJob(null);
        if (message) setError(message);
      }}>
        {"report" in printJob
          ? <ZReport inline report={printJob.report} company={company} format={format} />
          : <CashTicket inline session={printJob.session} company={company} format={format} kind={printJob.kind} />}
      </AutomaticDocumentPrint>}
    </div>
  );
}
