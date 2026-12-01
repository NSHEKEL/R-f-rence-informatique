import { CloudOff, RefreshCw, Wifi, X } from "lucide-react";
import { useNetwork } from "../context/NetworkContext";
import { desktopOffline } from "../lib/desktopOffline";
import { pendingSales, rejectedSales } from "../lib/offline";

/** Connection state shown on every screen, with the offline ticket count. */
export default function NetworkBanner() {
  const {
    online,
    serverReachable,
    workstationStatus,
    pendingCount,
    justReconnected,
    syncErrors,
    rejected,
    journal,
    dismissRejectedSale,
  } = useNetwork();

  if (desktopOffline.writesEnabled === false && (desktopOffline.available() || desktopOffline.local())) {
    const legacy = [...pendingSales(), ...rejectedSales()];
    return <div className="no-print space-y-2 px-5 pt-4 lg:px-7">
      {journal?.network_outage && <div role="status" className="rounded-xl bg-amber-100 px-4 py-3 text-sm font-semibold text-amber-900">Serveur local indisponible — reconnexion automatique… Le panier est conservé.</div>}
      {pendingCount > 0 && <p className="text-xs text-amber-800">{pendingCount} opération(s) antérieure(s) à rapprocher — originaux conservés.</p>}
      {syncErrors.length > 0 && <p role="status" className="text-sm text-red-700">{syncErrors.join(" ; ")}</p>}
      {legacy.length > 0 && <details className="rounded-xl border border-amber-200 px-4 py-2 text-xs">
        <summary>{legacy.length} ancien(s) ticket(s) à vérifier sur ce poste — originaux conservés</summary>
        <p>Faites vérifier ces pièces par l'administrateur pour régularisation. Aucun envoi automatique : vérifiez une éventuelle vente déjà enregistrée avant toute ressaisie.</p>
        <ul>{legacy.map((entry, index) => <li key={index}>{entry.snapshot.reference} — total {entry.snapshot.total}{entry.reason && ` — ${entry.reason}`}</li>)}</ul>
      </details>}
      {Boolean(journal?.to_review?.length) && <details className="rounded-xl border border-amber-200 px-4 py-2 text-xs">
        <summary>{journal!.to_review!.length} ancien(s) ticket(s) du journal à vérifier</summary>
        <ul>{journal!.to_review!.map((row) => <li key={row.id}>{row.reference} — {row.reason}</li>)}</ul>
        <p>Originaux conservés ; vérifiez une éventuelle ressaisie avant toute régularisation.</p>
      </details>}
    </div>;
  }

  return (
    <div className="no-print space-y-2 px-5 pt-4 lg:px-7">
      {journal?.issue && <div role="status" data-code={journal.issue.code} className="rounded-xl bg-amber-100 px-4 py-3 text-sm text-amber-900">
        <p className="font-semibold">{journal.issue.message}</p>
        <p>{journal.issue.reason}</p>
        {online && ["till_other_workstation", "till_workstation_unverified"].includes(journal.issue.code) && <p>Les ventes en ligne restent possibles ; ne vendez pas hors ligne sur ce poste avec cette caisse.</p>}
        <small>Code : {journal.issue.code}</small>
      </div>}
      <div className={`flex items-center gap-2 text-xs font-medium ${online ? "text-emerald-700" : "text-amber-800"}`}>
        {online ? <Wifi size={13} /> : <CloudOff size={13} />}
        {online ? "Connecté" : serverReachable ? "Serveur joignable — poste non autorisé" : desktopOffline.available() && desktopOffline.writesEnabled === false ? "Serveur local indisponible — reconnexion automatique…" : "Hors ligne"}
        {journal?.last_synced && pendingCount === 0 && <span>— Synchronisation terminée à {new Date(journal.last_synced).toLocaleTimeString("fr-FR")}</span>}
        {syncErrors.length > 0 && <span className="text-red-700">— Erreur de synchronisation</span>}
        {online && !justReconnected && pendingCount > 0 && <span>— {pendingCount} élément(s) en attente de synchronisation</span>}
      </div>
      {serverReachable && workstationStatus && workstationStatus !== "approved" && <div className="rounded-xl bg-amber-100 px-4 py-3 text-sm text-amber-900">
        <strong>{workstationStatus === "blocked" ? "Ce poste est bloqué." : "Ce poste est en attente d'autorisation."}</strong> Sur l'ordinateur principal, demandez à un administrateur d'ouvrir Configuration → Réseau et d'autoriser l'adresse IP de ce poste. Les tickets en attente restent conservés localement.
      </div>}
      {!online && !serverReachable && (
        <div className="flex items-center gap-3 rounded-xl bg-amber-100 px-4 py-3 text-sm font-semibold text-amber-900">
          <CloudOff size={18} />
          <span>
            {desktopOffline.available() && desktopOffline.writesEnabled === false ? "Serveur local indisponible — reconnexion automatique… Aucun nouvel encaissement local. Le panier reste conservé." : "Hors ligne — stock possiblement non actualisé. Les opérations validées sont conservées sur ce poste jusqu'à leur confirmation par le serveur."}
          </span>
          {pendingCount > 0 && (
            <span className="ml-auto flex items-center gap-1.5 rounded-lg bg-amber-200 px-2.5 py-1 text-xs">
              <RefreshCw size={13} /> {pendingCount} élément(s) en attente
            </span>
          )}
        </div>
      )}
      {online && justReconnected && (
        <div className="flex items-center gap-3 rounded-xl bg-emerald-100 px-4 py-3 text-sm font-semibold text-emerald-900">
          <Wifi size={18} />
          <span>Vous êtes connecté au réseau</span>
          {pendingCount > 0 && (
            <span className="ml-auto text-xs">
              Synchronisation de {pendingCount} élément(s)...
            </span>
          )}
        </div>
      )}
      {(rejected.length > 0 || syncErrors.length > 0) && (
        <div className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700">
          <p className="font-semibold">
            Opérations à vérifier — originaux conservés :
          </p>
          <ul className="mt-1 space-y-1">
            {rejected.map((entry) => (
              <li
                key={entry.snapshot.reference}
                className="flex items-center gap-2"
              >
                <span>
                  {entry.snapshot.reference} — {entry.reason} (total{" "}
                  {entry.snapshot.total})
                </span>
                <button
                  type="button"
                  onClick={() =>
                    dismissRejectedSale(entry.snapshot.reference)
                  }
                  className="ml-auto flex items-center gap-1 rounded-lg bg-red-100 px-2 py-0.5 text-xs font-semibold hover:bg-red-200"
                  title="Marquer comme resaisi"
                >
                  <X size={12} /> Resaisi
                </button>
              </li>
            ))}
            {syncErrors.map((message) => <li key={message}>{message}</li>)}
          </ul>
        </div>
      )}
      {journal && journal.pending.length > 0 && <details className="rounded-xl border border-amber-200 px-4 py-2 text-xs">
        <summary className="cursor-pointer">{journal.pending.filter((row) => row.kind === "sale").length} vente(s) en attente · {journal.pending.length} opération(s) conservée(s)</summary>
        <ul className="mt-2 max-h-40 space-y-1 overflow-auto">{journal.pending.map((row) => <li key={row.id} data-code={row.code}>{row.reference} — {row.state === "conflict" ? row.message || "Une opération nécessite un rapprochement ; l'original reste conservé." : "En attente"}{row.reason && <details><summary>Détail du rapprochement{row.code ? ` (${row.code})` : ""}</summary>{row.reason}</details>}</li>)}</ul>
        <p className="mt-2 text-slate-500">Ne ressaisissez pas un ticket en attente : son identifiant empêche les doublons.</p>
      </details>}
      {Boolean(journal?.to_review?.length) && <details className="rounded-xl border border-amber-200 px-4 py-2 text-xs">
        <summary className="cursor-pointer">{journal!.to_review!.length} ancien(s) ticket(s) à vérifier — hors file de synchronisation</summary>
        <p>Ces rejets restent conservés. Vérifiez les pièces et une éventuelle ressaisie avant toute nouvelle vente ; ils ne bloquent pas la consolidation.</p>
        <ul className="mt-2 max-h-40 space-y-1 overflow-auto">{journal!.to_review!.map((row) => <li key={row.id}>{row.reference} — {row.reason}</li>)}</ul>
      </details>}
    </div>
  );
}
