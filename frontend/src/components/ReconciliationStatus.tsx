import { useNetwork } from "../context/NetworkContext";
import { pendingSales, rejectedSales } from "../lib/offline";

export default function ReconciliationStatus() {
  const { pendingCount, syncErrors, journal } = useNetwork();
  const legacy = [...pendingSales(), ...rejectedSales()];
  const rows = [...(journal?.pending || []), ...(journal?.to_review || [])];
  return <div className="space-y-2 text-xs">
    {pendingCount > 0 && <p>{pendingCount} opération(s) antérieure(s) à rapprocher — originaux conservés.</p>}
    {syncErrors.length > 0 && <p role="status">{syncErrors.join(" ; ")}</p>}
    {rows.length > 0 && <ul>{rows.map((row) => <li key={row.id}>{row.reference} — {row.reason || "En attente de rapprochement"}</li>)}</ul>}
    {legacy.length > 0 && <details>
      <summary>{legacy.length} ancien(s) ticket(s) à vérifier sur ce poste — originaux conservés</summary>
      <p>Aucun envoi automatique : vérifiez une éventuelle vente déjà enregistrée avant toute ressaisie.</p>
      <ul>{legacy.map((entry, index) => <li key={index}>{entry.snapshot.reference} — total {entry.snapshot.total}{entry.reason && ` — ${entry.reason}`}</li>)}</ul>
    </details>}
  </div>;
}
