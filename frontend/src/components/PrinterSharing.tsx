/**
 * Configuration → Imprimantes — sharing section.
 *
 * "Mes imprimantes" are the queues of this workstation, each with its share
 * switch. "Imprimantes du réseau" are the printers other workstations publish,
 * with their owner poste, address and live state. Everything refreshes on its
 * own; nothing here touches the classic Windows sharing or the existing local
 * print path.
 */
import { useCallback, useEffect, useState } from "react";
import { Printer, RefreshCw, Share2 } from "lucide-react";
import {
  announceNow,
  cachedKey,
  ensureShareSetup,
  fetchDirectory,
  localJobs,
  localSharedPrinters,
  setPrinterShared,
  submitRemoteJob,
  type DirectoryPoste,
  type SharedPrinterInfo,
} from "../lib/printShare";

interface JobRow {
  job_id: string;
  printer: string;
  requester: string;
  status: string;
  error: string;
  created: number;
}

const JOB_LABELS: Record<string, { label: string; className: string }> = {
  queued: { label: "En attente", className: "bg-amber-50 text-amber-700" },
  printing: { label: "En cours", className: "bg-blue-50 text-blue-700" },
  done: { label: "Imprimé", className: "bg-emerald-50 text-emerald-700" },
  error: { label: "Erreur", className: "bg-red-50 text-red-700" },
  uncertain: { label: "Résultat incertain", className: "bg-orange-50 text-orange-700" },
};

function stateOf(poste: DirectoryPoste): { label: string; className: string } {
  if (poste.stale) return { label: "Déconnecté", className: "bg-slate-100 text-slate-500" };
  return { label: "Connecté", className: "bg-emerald-50 text-emerald-700" };
}

export default function PrinterSharing() {
  const [configured, setConfigured] = useState(false);
  const [mine, setMine] = useState<SharedPrinterInfo[]>([]);
  const [postes, setPostes] = useState<DirectoryPoste[]>([]);
  const [offline, setOffline] = useState(false);
  const [jobs, setJobs] = useState<JobRow[]>([]);
  const [busy, setBusy] = useState<string[]>([]);
  const [message, setMessage] = useState("");
  const [activating, setActivating] = useState(false);
  const [testing, setTesting] = useState("");

  const refresh = useCallback(async () => {
    try {
      const local = await localSharedPrinters();
      setMine(local.printers);
      setConfigured(local.key_configured);
    } catch {
      setMine([]);
    }
    const directory = await fetchDirectory();
    setPostes(directory.postes);
    setOffline(directory.offline);
    try {
      const queue = await localJobs();
      setJobs(queue.jobs as JobRow[]);
      setBusy(queue.busy);
    } catch {
      setJobs([]);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 15_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  async function activate() {
    setActivating(true);
    setMessage("");
    const result = await ensureShareSetup();
    setMessage(result.message);
    if (result.ok) {
      await announceNow();
      void refresh();
    }
    setActivating(false);
  }

  async function toggle(name: string, shared: boolean) {
    try {
      await setPrinterShared(name, shared);
      await announceNow();
      void refresh();
      setMessage(shared ? `« ${name} » est partagée avec les autres postes.` : `« ${name} » n'est plus partagée.`);
    } catch {
      setMessage("Le service d'impression de ce poste ne répond pas — EasyGest est-il lancé sur cet ordinateur ?");
    }
  }

  async function testRemote(poste: DirectoryPoste, printer: string) {
    const key = `${printer}@${poste.ip}`;
    setTesting(key);
    setMessage("");
    const result = await submitRemoteJob(
      { ip: poste.ip, port: poste.port, station: poste.station || poste.hostname || poste.ip, printer },
      `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      {
        lines: [
          { text: "TEST EASYGEST", align: "center", big: true },
          { text: `Imprimante : ${printer}`, align: "center" },
          { text: `Poste : ${poste.station || poste.hostname || poste.ip}`, align: "center" },
          { text: "Partage réseau local", align: "center" },
        ],
        cut: true,
      }
    );
    setMessage(result.message);
    setTesting("");
    void refresh();
  }

  const remotePrinters = postes.flatMap((poste) =>
    poste.printers.map((printer) => ({ poste, printer }))
  );

  return (
    <div className="card p-6">
      <div className="mb-4 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Share2 size={18} className="text-brand-600" />
          <h3 className="text-base font-bold text-slate-900">Partage des imprimantes entre postes</h3>
        </div>
        <button type="button" className="btn-ghost" onClick={() => void refresh()}>
          <RefreshCw size={16} /> Actualiser
        </button>
      </div>

      {!configured ? (
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
          <p className="text-sm text-slate-600">
            Le partage permet aux autres postes du magasin d'imprimer sur les imprimantes de celui-ci,
            et réciproquement — sans configuration Windows, sans internet. L'activation se fait avec un
            compte administrateur et ne change rien aux impressions actuelles.
          </p>
          <button type="button" className="btn-primary mt-3" onClick={() => void activate()} disabled={activating}>
            {activating ? "Activation..." : "Activer le partage sur ce poste"}
          </button>
        </div>
      ) : (
        <>
          <h4 className="mb-2 text-sm font-semibold text-slate-700">Mes imprimantes</h4>
          {mine.length === 0 ? (
            <p className="text-sm text-slate-500">Service d'impression local introuvable sur ce poste.</p>
          ) : (
            <div className="mb-5 overflow-x-auto">
              <table className="w-full text-sm">
                <tbody>
                  {mine.map((printer) => (
                    <tr key={printer.name} className="border-t border-slate-100">
                      <td className="py-2 pr-4 font-medium text-slate-800">
                        {printer.name}
                        {printer.busy && (
                          <span className="ml-2 rounded bg-blue-50 px-1.5 py-0.5 text-xs text-blue-700">Occupée</span>
                        )}
                      </td>
                      <td className="py-2 pr-4 text-slate-500">{printer.status || "—"}</td>
                      <td className="py-2 pr-4 text-right">
                        <label className="inline-flex items-center gap-2 text-sm text-slate-700">
                          <input
                            type="checkbox"
                            checked={!!printer.shared}
                            onChange={(event) => void toggle(printer.name, event.target.checked)}
                          />
                          Partager cette imprimante
                        </label>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <h4 className="mb-2 text-sm font-semibold text-slate-700">
            Imprimantes partagées sur le réseau
            {offline && <span className="ml-2 rounded bg-amber-50 px-1.5 py-0.5 text-xs text-amber-700">serveur injoignable — dernière liste connue</span>}
          </h4>
          {remotePrinters.length === 0 ? (
            <p className="mb-5 text-sm text-slate-500">
              Aucune imprimante partagée par les autres postes pour l'instant. Activez le partage sur un autre
              poste et cochez « Partager cette imprimante » chez lui.
            </p>
          ) : (
            <div className="mb-5 overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                    <tr className="text-left text-slate-500">
                    <th className="py-1 pr-4">Imprimante</th>
                    <th className="py-1 pr-4">Poste propriétaire</th>
                    <th className="py-1 pr-4">Adresse</th>
                    <th className="py-1 pr-4">État</th>
                    <th className="py-1 pr-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {remotePrinters.map(({ poste, printer }) => {
                    const state = stateOf(poste);
                    const key = `${printer.name}@${poste.ip}`;
                    const isBusy = busy.includes(printer.name);
                    return (
                      <tr key={key} className="border-t border-slate-100">
                        <td className="py-2 pr-4 font-medium text-slate-800">
                          <Printer size={14} className="mr-1 inline text-slate-400" />
                          {printer.name}
                          <span className="block text-xs font-normal text-slate-400">{printer.kind || ""}</span>
                        </td>
                        <td className="py-2 pr-4 text-slate-600">{poste.station || poste.hostname || "—"}</td>
                        <td className="py-2 pr-4 text-slate-500">{poste.ip}:{poste.port}</td>
                        <td className="py-2 pr-4">
                          <span className={`rounded px-1.5 py-0.5 text-xs ${state.className}`}>
                            {isBusy ? "Occupé" : state.label}
                          </span>
                        </td>
                        <td className="py-2 pr-4 text-right">
                          <button
                            type="button"
                            className="btn-ghost"
                            disabled={testing === key || !cachedKey()}
                            onClick={() => void testRemote(poste, printer.name)}
                          >
                            {testing === key ? "Test en cours..." : "Tester l'impression"}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <h4 className="mb-2 text-sm font-semibold text-slate-700">Travaux reçus par ce poste</h4>
          {jobs.length === 0 ? (
            <p className="text-sm text-slate-500">Aucun travail d'impression réseau reçu pour l'instant.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <tbody>
                  {jobs.slice(0, 10).map((job) => {
                    const state = JOB_LABELS[job.status] || JOB_LABELS.queued;
                    return (
                      <tr key={job.job_id} className="border-t border-slate-100">
                        <td className="py-2 pr-4 text-slate-600">{new Date(job.created * 1000).toLocaleTimeString("fr-FR")}</td>
                        <td className="py-2 pr-4 font-medium text-slate-800">{job.printer}</td>
                        <td className="py-2 pr-4 text-slate-500">{job.requester || "—"}</td>
                        <td className="py-2 pr-4">
                          <span className={`rounded px-1.5 py-0.5 text-xs ${state.className}`}>{state.label}</span>
                          {job.error && <span className="block text-xs text-red-500">{job.error}</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
      {message && <p className="mt-3 rounded bg-slate-50 px-3 py-2 text-sm text-slate-600">{message}</p>}
    </div>
  );
}
