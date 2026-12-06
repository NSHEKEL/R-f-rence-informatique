import { useEffect, useState } from "react";
import api, { getServerUrl } from "../api/client";
import { useAuth } from "../context/AuthContext";
import { initializeReceiptNotifications, localReceiptQueue, RECEIPT_QUEUE_CHANGED, receiptEntries, withReceiptLock, type ReceiptEntry } from "../lib/receiptQueue";
import { durableReceiptStorage } from "../lib/receiptStorage";
import SalePrintModal from "./SalePrintModal";

export default function ReceiptQueueSettings() {
  const { isAdmin } = useAuth();
  const [entries, setEntries] = useState<ReceiptEntry[]>([]);
  const [selected, select] = useState<ReceiptEntry | null>(null);
  const [message, setMessage] = useState("");
  useEffect(() => {
    if (!isAdmin) return;
    initializeReceiptNotifications();
    let active = true;
    const changed = () => {
      void receiptEntries(durableReceiptStorage()).then((rows) => {
        if (active) setEntries(rows.filter((entry) => JSON.parse(entry.scope)[0] === getServerUrl()));
      }).catch(() => { if (active) setMessage("File locale illisible : originaux conservés. Ne videz pas les données du navigateur."); });
    };
    window.addEventListener(RECEIPT_QUEUE_CHANGED, changed);
    window.addEventListener("storage", changed);
    changed();
    return () => { active = false; window.removeEventListener(RECEIPT_QUEUE_CHANGED, changed); window.removeEventListener("storage", changed); };
  }, [isAdmin]);
  if (!isAdmin) return null;
  async function retry(entry: ReceiptEntry) {
    try {
      await withReceiptLock(entry.scope, async () => {
        const result = await api.post("/sales/reconcile-receipt", { payload: entry.payload, user_id: JSON.parse(entry.scope)[1] });
        if (result.data.reference) {
          await localReceiptQueue(entry.scope).confirm(entry.payload.client_id, result.data);
        }
      });
      setMessage("Ticket rapproché sans réimpression automatique.");
    } catch { setMessage("Rapprochement refusé ; original conservé."); }
  }
  return <section className="space-y-2"><h4 className="font-bold">Tickets provisoires de ce poste</h4>
    <p className="text-xs">Les originaux et références officielles sont conservés. Ne supprimez pas les données du navigateur.</p>
    {message && <p role="status">{message}</p>}
    <ul className="max-h-72 space-y-2 overflow-auto text-xs">{entries.map((entry) => <li className="rounded border p-2" key={entry.payload.client_id}>
      {entry.sale?.reference ?? entry.payload.client_id} · {entry.state} · caisse {entry.payload.cash_session_id} {entry.official && `→ ${entry.official.reference}`}
      {entry.reason && <p>{entry.reason}</p>}
      {entry.printStarted && <p>Impression lancée : {entry.printStarted}. Vérifiez le papier avant toute réimpression.</p>}
      {entry.state === "refused" && <><button className="btn-secondary" onClick={() => void retry(entry)}>Vérifier et réessayer</button>
        <button className="btn-secondary" onClick={() => { const reason = window.prompt("Motif de classement vérifié (minimum 5 caractères) :"); if (reason && reason.trim().length >= 5) void localReceiptQueue(entry.scope).update(entry.payload.client_id, { state: "reviewed", reason }).catch(() => setMessage("Classement non conservé : original inchangé.")); }}>Classer vérifié</button></>}
      {entry.sale && entry.config && <button className="btn-secondary" onClick={() => select(entry)}>Réimprimer</button>}
    </li>)}</ul>
    {selected?.sale && selected.config && <SalePrintModal sale={selected.sale} company={selected.company ?? null} config={{ ...selected.config, auto_print: false }} kick={[]} onClose={() => select(null)} onPrinted={() => {}} />}
  </section>;
}
