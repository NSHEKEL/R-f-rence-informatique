import { useCallback, useEffect, useState } from "react";
import axios from "axios";
import api, { getServerUrl } from "../api/client";
import { apiErrorMessage } from "../lib/apiErrors";

interface StandbyConfig {
  enabled: boolean; server: string; configured: boolean;
  last_copy_at: string | null; last_error: string;
}
interface Copy { name: string; size: number; created_at: string }

export default function FailoverPanel() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const [oldServer, setOldServer] = useState(getServerUrl());
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmWord, setConfirmWord] = useState("");

  const [finishPassword, setFinishPassword] = useState("");

  const [standby, setStandby] = useState<StandbyConfig | null>(null);
  const [standbyServer, setStandbyServer] = useState("");
  const [standbyToken, setStandbyToken] = useState("");
  const [copies, setCopies] = useState<Copy[]>([]);
  const [standbyConfirm, setStandbyConfirm] = useState("");

  const load = useCallback(async () => {
    try {
      const [config, list] = await Promise.all([
        api.get<StandbyConfig>("/network/failover/standby/config"),
        api.get<Copy[]>("/network/failover/standby/copies"),
      ]);
      setStandby(config.data);
      setStandbyServer(config.data.server || "");
      setCopies(list.data);
    } catch { /* panel stays on its last state */ }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function run(work: () => Promise<{ data: { detail?: string } }>) {
    setBusy(true); setMessage(""); setError("");
    try {
      const response = await work();
      setMessage(response.data.detail || "Opération terminée.");
      void load();
    } catch (err) {
      const detail = axios.isAxiosError(err) ? err.response?.data?.detail : null;
      setError(apiErrorMessage(detail, "Opération impossible."));
    } finally { setBusy(false); }
  }

  const remoteClient = Boolean(getServerUrl());
  if (remoteClient) {
    return <div className="card space-y-4 p-5">
      <h2 className="text-sm font-bold text-slate-900">Transfert du serveur principal</h2>
      <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">
        Ce poste est configuré comme client du serveur {getServerUrl()}. La bascule copie la base sur la machine
        où elle est lancée : ouvrez EasyGest directement sur le futur serveur, sans adresse de serveur dans
        l'écran de connexion, puis revenez ici. C'est aussi sur cette machine qu'il faut activer le poste de secours.
      </p>
    </div>;
  }

  return <div className="card space-y-4 p-5">
    <h2 className="text-sm font-bold text-slate-900">Transfert du serveur principal</h2>
    {message && <p role="status" className="rounded-xl bg-emerald-50 p-3 text-sm text-emerald-900">{message}</p>}
    {error && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-900">{error}</p>}

    <div className="space-y-2 rounded-xl border border-slate-200 p-3">
      <h3 className="text-sm font-semibold">Devenir le serveur principal</h3>
      <p className="text-xs text-slate-500">
        Ce poste récupère une copie vérifiée de l'ancien serveur, qui arrête alors d'accepter des ventes.
        Après la copie, fermez puis rouvrez EasyGest ici, puis finalisez la bascule ci-dessous.
      </p>
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="label">Ancien serveur
          <input className="input" value={oldServer} onChange={(e) => setOldServer(e.target.value)} placeholder="http://192.168.1.22:8000" />
        </label>
        <label className="label">Nom d'utilisateur administrateur
          <input className="input" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" />
        </label>
        <label className="label">Mot de passe
          <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
        </label>
        <label className="label">Saisissez DEVENIR
          <input className="input" value={confirmWord} onChange={(e) => setConfirmWord(e.target.value)} />
        </label>
      </div>
      <button className="btn-primary" disabled={busy || confirmWord !== "DEVENIR" || !oldServer || !username || !password}
        onClick={() => void run(() => api.post("/network/failover/takeover", { old_server: oldServer, username, password, confirm: confirmWord }))}>
        Copier et devenir le serveur
      </button>
    </div>

    <div className="space-y-2 rounded-xl border border-slate-200 p-3">
      <h3 className="text-sm font-semibold">Finaliser la bascule (après redémarrage)</h3>
      <p className="text-xs text-slate-500">À n'utiliser qu'après la copie et le redémarrage de ce poste : l'ancien serveur apprend la nouvelle adresse et les autres postes basculent tout seuls.</p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="label">Mot de passe administrateur
          <input className="input" type="password" value={finishPassword} onChange={(e) => setFinishPassword(e.target.value)} />
        </label>
        <button className="btn-primary" disabled={busy || !finishPassword}
          onClick={() => void run(() => api.post("/network/failover/takeover/finish", { password: finishPassword }))}>
          Finaliser la bascule
        </button>
      </div>
    </div>

    <div className="space-y-2 rounded-xl border border-slate-200 p-3">
      <h3 className="text-sm font-semibold">Poste de secours</h3>
      <p className="text-xs text-slate-500">
        Ce poste reçoit une copie vérifiée du serveur principal environ toutes les 15 minutes.
        Si le serveur principal tombe en panne, la dernière copie permet de reprendre ici.
        Le jeton se crée sur le serveur principal (bouton ci-dessous, à n'utiliser que sur le serveur principal lui-même).
      </p>
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="label">Adresse du serveur principal
          <input className="input" value={standbyServer} onChange={(e) => setStandbyServer(e.target.value)} placeholder="http://192.168.1.50:8000" />
        </label>
        <label className="label">Jeton de secours {standby?.configured ? "(enregistré)" : ""}
          <input className="input" type="password" value={standbyToken} onChange={(e) => setStandbyToken(e.target.value)} placeholder={standby?.configured ? "••••••••" : ""} />
        </label>
      </div>
      <div className="flex flex-wrap gap-2">
        <button className="btn-secondary" disabled={busy || !standbyServer || (!standbyToken && !standby?.configured)}
          onClick={() => void run(() => api.post("/network/failover/standby/config", { enabled: true, server: standbyServer, token: standbyToken }))}>
          Activer la copie de secours
        </button>
        {standby?.enabled && <button className="btn-secondary" disabled={busy}
          onClick={() => void run(() => api.post("/network/failover/standby/config", { enabled: false, server: standbyServer, token: "" }))}>
          Désactiver
        </button>}
        <button className="btn-secondary" disabled={busy}
          onClick={() => void run(async () => {
            const response = await api.post("/network/failover/standby-token");
            window.prompt("Copiez ce jeton sur le poste de secours :", response.data.token);
            return response;
          })}>
          Créer un jeton (sur le serveur principal)
        </button>
      </div>
      {standby?.enabled && <p className="text-xs text-slate-500">
        Dernière copie : {standby.last_copy_at ? new Date(standby.last_copy_at).toLocaleString("fr-FR") : "aucune pour l'instant"}
        {standby.last_error ? ` — erreur : ${standby.last_error}` : ""}
      </p>}
      {copies.length > 0 && <div className="space-y-2">
        <p className="text-xs text-slate-500">{copies.length} copie(s) de secours disponible(s), la plus récente : {copies[0].name}</p>
        <div className="flex flex-wrap items-end gap-2 rounded-xl bg-amber-50 p-3">
          <label className="label">Pour reprendre après une panne, saisissez DEVENIR
            <input className="input" value={standbyConfirm} onChange={(e) => setStandbyConfirm(e.target.value)} />
          </label>
          <button className="btn-primary" disabled={busy || standbyConfirm !== "DEVENIR"}
            onClick={() => void run(() => api.post("/network/failover/takeover/from-standby", { confirm: standbyConfirm }))}>
            Devenir le serveur depuis la copie
          </button>
        </div>
      </div>}
    </div>
  </div>;
}
