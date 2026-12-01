import type { Product, Sale, User } from "../types";

export interface DesktopAccount {
  access_token: string;
  user: User;
  rights: string[];
  offline_ready?: boolean;
  fingerprint?: string;
  warning?: string;
  expires_at?: number;
}
export interface OfflineIssue {
  code: string;
  message: string;
  reason: string;
  workstation?: string;
}
export interface JournalState {
  online: boolean;
  server_reachable?: boolean;
  network_outage?: boolean;
  probe_failed?: boolean;
  last_contact?: string | null;
  locked: boolean;
  checking: boolean;
  journal_session: boolean;
  online_till?: { local_id: number; server_id: number } | null;
  pending: { id: string; kind: string; state: string; reference: string; reason: string; code?: string; message?: string }[];
  issue?: OfflineIssue | null;
  to_review?: { id: string; kind: string; state: string; reference: string; reason: string }[];
  last_synced: string | null;
  revoked?: boolean;
  synced?: number;
}

let nonce = "";
let local = false;
let unsupported = false;
let ready = false;
let serverAddress = () => localStorage.getItem("ri_server_url") || window.location.origin;
const localHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
let state: JournalState = { online: true, network_outage: false, locked: true, checking: false, journal_session: false, pending: [], last_synced: null };
let refreshGeneration = 0;
let refreshing: Promise<JournalState> | null = null;
let syncing: Promise<JournalState> | null = null;
let sessionGeneration = 0;

function remoteApi() {
  try {
    const target = new URL(serverAddress() || window.location.origin);
    return target.hostname !== window.location.hostname && !localHosts.has(target.hostname.toLowerCase()) && !/^127\.\d+\.\d+\.\d+$/.test(target.hostname);
  } catch { return false; }
}

export class DesktopOfflineError extends Error {
  isAxiosError = true;
  response: { status: number; data: { detail: string; code?: string; reason?: string } };
  constructor(status: number, message: string, code?: string, reason?: string) {
    super(message);
    this.response = { status, data: { detail: message, code, reason } };
  }
}

export async function initializeDesktopOffline(address?: () => string) {
  if (address) serverAddress = address;
  if (!["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname)) return;
  local = true;
  try {
    const response = await fetch("/api/local-offline/bootstrap", { method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(1500) });
    if (response.status === 404) { local = false; return; }
    local = true;
    const result = await response.json();
    unsupported = result.supported === false;
    if (!response.ok || !result.supported) return;
    nonce = result.nonce;
    for (const host of result.local_hosts || []) localHosts.add(host.toLowerCase());
    ready = true;
    state.locked = result.locked;
    localStorage.setItem("ri_workstation_id", result.device_id);
    if (result.server && !localStorage.getItem("ri_server_url")) localStorage.setItem("ri_server_url", result.server);
  } catch { /* online use remains available; never fake a successful local write */ }
}

export const desktopOffline = {
  writesEnabled: false,
  available: () => ready && remoteApi(),
  local: () => local,
  state: () => state,
  async recoverLocal(token: string) {
    if (!local || unsupported || remoteApi()) return;
    if (!ready) throw new DesktopOfflineError(507, "Journal local indisponible : ne rouvrez pas la caisse, vérifiez le profil Windows et relancez EasyGest");
    const response = await fetch("/api/local-offline/recover", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Easygest-Offline": nonce, Authorization: "Bearer " + token },
    });
    const result = await response.json();
    if (!response.ok) throw new DesktopOfflineError(response.status, typeof result.detail === "string" ? result.detail : "Récupération du journal local impossible : ne rouvrez pas la caisse");
  },
  async command<T>(action: string, params: Record<string, unknown> = {}): Promise<T> {
    if (["login", "connect", "logout", "resume"].includes(action)) {
      sessionGeneration += 1;
      refreshGeneration += 1;
      refreshing = null;
      syncing = null;
    }
    if (!ready) throw new DesktopOfflineError(507, "Journal durable indisponible sur ce poste : vente hors ligne non validée");
    const response = await fetch("/api/local-offline/command", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Easygest-Offline": nonce },
      body: JSON.stringify({ action, params }), signal: AbortSignal.timeout(action === "login" ? 35000 : action === "connect" ? 25000 : action === "sync" ? 30000 : 15000),
    });
    const result = await response.json();
    if (!response.ok) throw new DesktopOfflineError(response.status, typeof result.detail === "string" ? result.detail : "Opération locale impossible", result.code, result.reason);
    if (action === "remember" && Object.prototype.hasOwnProperty.call(result, "issue") && JSON.stringify(state.issue ?? null) !== JSON.stringify(result.issue ?? null)) {
      state = { ...state, issue: result.issue };
      window.dispatchEvent(new Event("ri:queue"));
    }
    return result as T;
  },
  async refresh(sync = false): Promise<JournalState> {
    if (sync) {
      if (syncing) return syncing;
      const session = sessionGeneration;
      const pending = this.command<JournalState>("sync").then(() => {
        if (session !== sessionGeneration) return state;
        refreshing = null;
        return this.refresh();
      }).finally(() => {
        if (syncing === pending) syncing = null;
      });
      syncing = pending;
      return pending;
    }
    if (refreshing) return refreshing;
    const generation = ++refreshGeneration;
    const pending = this.command<JournalState>("state").then((next) => {
      if (generation !== refreshGeneration) return state;
      state = next;
      window.dispatchEvent(new CustomEvent("ri:offline-state", { detail: next }));
      return next;
    }).finally(() => {
      if (refreshing === pending) refreshing = null;
    });
    refreshing = pending;
    return pending;
  },
  async login(server: string, email: string, password: string, trusted_fingerprint?: string) {
    const result = await this.command<DesktopAccount>("login", { server, email, password, trusted_fingerprint });
    if (result.offline_ready) await this.importLegacy();
    await this.refresh();
    return result;
  },
  async importLegacy() {
    const keys = ["ri_pending_sales", "ri_rejected_sales"];
    for (const key of keys) {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      try {
        const entries = JSON.parse(raw);
        if (!Array.isArray(entries) || entries.length === 0) continue;
        const stored = key === "ri_rejected_sales" ? entries.map((entry) => ({ ...entry, state: "rejected" })) : entries;
        const result = await this.command<{ stored: number }>("import_legacy", { entries: stored });
        if (result.stored === entries.length && localStorage.getItem(key) === raw) localStorage.removeItem(key);
      } catch { /* original file remains untouched until the durable import succeeds */ }
    }
  },
  async catalogue(images: boolean) {
    return this.command<{ data: Product[]; fromCache: boolean }>("catalogue", { images });
  },
  async sale(payload: unknown, snapshot: Sale) {
    const receipt = await this.command<Sale>("sale", { payload, snapshot });
    void this.refresh().catch(() => {});
    window.dispatchEvent(new Event("ri:queue"));
    return receipt;
  },
};
