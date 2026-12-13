import axios from "axios";
import { desktopOffline } from "../lib/desktopOffline";

const requestStarted = new WeakMap<object, number>();

const SERVER_URL_KEY = "ri_server_url";

/**
 * Address of the shared server. Empty means "same origin", which covers both
 * the desktop package and workstations that simply open the server's address.
 * A poste can also point at a central server (e.g. http://192.168.1.20:8000).
 */
const DEFAULT_PORT = "8000";

/**
 * Accepts what a shop actually types: "192.168.1.20", "192.168.1.20:8000"
 * or a full URL, and turns it into "http://192.168.1.20:8000".
 */
export function normalizeServerUrl(url: string): string {
  let value = url.trim().replace(/\/+$/, "");
  if (!value) return "";
  if (!/^https?:\/\//i.test(value)) value = `http://${value}`;
  try {
    const parsed = new URL(value);
    if (!parsed.port && parsed.protocol === "http:") parsed.port = DEFAULT_PORT;
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "";
  }
}

export function getServerUrl(): string {
  return (
    localStorage.getItem(SERVER_URL_KEY) ??
    (import.meta.env.VITE_API_URL as string | undefined) ??
    ""
  ).replace(/\/+$/, "");
}

/** Kept for call sites that only display the configured address. */
export const API_BASE = getServerUrl();

/**
 * Identify what answers at an address the user typed as "server": a shop
 * backend (EasyGest server poste), the hosted central console — a common
 * mix-up that makes every call fail with HTTP 405 — or nothing at all.
 */
export async function probeServer(
  base: string
): Promise<{ kind: "shop"; app: string } | { kind: "central" } | { kind: "down" }> {
  try {
    const res = await axios.get<{ app: string }>(`${base}/api/health`, {
      timeout: 5000,
    });
    return { kind: "shop", app: res.data.app || "EasyGest" };
  } catch {
    // not a shop server — maybe the hosted central console?
  }
  try {
    await axios.get(`${base}/api/central/health`, { timeout: 5000 });
    return { kind: "central" };
  } catch {
    return { kind: "down" };
  }
}

export function setServerUrl(url: string): void {
  const clean = normalizeServerUrl(url);
  if (clean) localStorage.setItem(SERVER_URL_KEY, clean);
  else localStorage.removeItem(SERVER_URL_KEY);
}


/** After a takeover the old server keeps answering but is locked: ask it once
 * where the new principal lives, repoint this poste and retry the request. */
async function followFailover(config: any): Promise<any | undefined> {
  if (!config || config._failoverRetried) return undefined;
  const current = getServerUrl();
  const probeBase = current || window.location.origin;
  try {
    const probe = await axios.get<{ moved: boolean; new_server: string }>(
      `${probeBase}/api/network/failover/moved`, { timeout: 4000 });
    const target = probe.data?.moved ? normalizeServerUrl(probe.data.new_server || "") : "";
    if (!target || target === current) return undefined;
    setServerUrl(target);
    window.dispatchEvent(new CustomEvent("ri:server-moved", { detail: target }));
    const retry = { ...config, _failoverRetried: true };
    delete retry.baseURL;
    return await api.request(retry);
  } catch {
    return undefined;
  }
}

const api = axios.create();

// Resolved per request so a new server address applies without a reload.
api.interceptors.request.use(async (config) => {
  requestStarted.set(config, Date.now());
  config.baseURL = `${getServerUrl()}/api`;
  let workstation = localStorage.getItem("ri_workstation_id");
  if (!workstation) {
    workstation = `poste-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    localStorage.setItem("ri_workstation_id", workstation);
  }
  config.headers["X-Workstation-Name"] = workstation;
  const token = localStorage.getItem("ri_token");
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  if (desktopOffline.available()) {
    const state = desktopOffline.state();
    const path = (config.url || "").split("?")[0];
    const method = (config.method || "get").toUpperCase();
    if (desktopOffline.writesEnabled === false && method === "POST" && path === "/cash-sessions/close") {
      const payload = typeof config.data === "string" ? JSON.parse(config.data) : config.data;
      const current = await desktopOffline.command<{ pending: number }>("closure_check", { cash_session_id: payload?.cash_session_id });
      if (current.pending) {
        const message = "Des opérations locales de cette caisse restent à rapprocher. Clôture bloquée : attendez leur synchronisation ou faites vérifier le journal par un administrateur. Ne ressaisissez pas ces opérations.";
        throw new axios.AxiosError(message, "ERR_BAD_REQUEST", config, undefined, { status: 409, statusText: "Conflict", data: { detail: message, code: "local_pending_before_close" }, headers: {}, config });
      }
    }
    const cash = path.startsWith("/cash-sessions");
    const scan = method === "GET" && path.startsWith("/products/by-code/");
    const posScan = scan && config.headers["X-Easygest-POS"] === "1";
    if (posScan) config.timeout = desktopOffline.writesEnabled === false ? 1500 : 800;
    const cached = ["/auth/me", "/permissions/me", "/settings/company", "/settings/printing", "/settings/pos-display", "/categories", "/license"].includes(path);
    if (desktopOffline.writesEnabled !== false && !state.locked && (((cash && (state.journal_session || !state.online)) || (scan && (!state.online || (posScan && state.server_reachable === false))) || (path === "/accounting/expenses" && method === "POST" && !state.online)) || (cached && !state.online))) {
      config.headers["X-Easygest-Journal"] = "1";
      config.adapter = async () => ({ data: await desktopOffline.command("request", { method, path, data: typeof config.data === "string" ? JSON.parse(config.data) : config.data }), status: 200, statusText: "OK", headers: {}, config });
    }
    if (desktopOffline.writesEnabled === false) {
      config.timeout ||= 10000;
    } else if (state.locked && !state.online && ["/auth/me", "/permissions/me"].includes(path)) {
      config.timeout = 800;
    } else if (!state.online) config.timeout = Math.min(config.timeout || 1500, 1500);
  }
  return config;
});

api.interceptors.response.use(
  async (response) => {
    const posScan = response.config.headers["X-Easygest-POS"] === "1" && response.config.url?.startsWith("/products/by-code/");
    if (!posScan && desktopOffline.available() && !desktopOffline.state().locked && response.config.method === "get" && response.config.headers["X-Easygest-Journal"] !== "1") {
      await desktopOffline.command("remember", { path: response.config.url || "", data: response.data, access_token: String(response.config.headers.Authorization || "").replace(/^Bearer /, "") }).catch(() => {});
    }
    return response;
  },
  async (error) => {
    if (error.config && (error.response?.data?.code === "server_moved" || !error.response)) {
      const retried = await followFailover(error.config);
      if (retried) return retried;
    }
    const serverOnlyDesktop = desktopOffline.writesEnabled === false && (desktopOffline.available() || desktopOffline.local());
    const remoteDenial = (error.response?.status === 401 || (error.response?.status === 403 &&
      (error.config?.url === "/auth/me" || error.response?.data?.detail === "Compte désactivé"))) &&
      error.config?.headers?.["X-Easygest-Journal"] !== "1";
    if (desktopOffline.writesEnabled === false && desktopOffline.available() && error.config) {
      void desktopOffline.command("network_event", { kind: remoteDenial ? "disconnect" : "request_failed", target: (error.config.baseURL || "") + (error.config.url || ""), error: error.code || "HTTP", status: error.response?.status ?? null, duration_ms: Date.now() - (requestStarted.get(error.config) ?? Date.now()) }).catch(() => {});
    }
    if (desktopOffline.writesEnabled === false && (desktopOffline.available() || desktopOffline.local()) && !error.response) {
      error.message = desktopOffline.state().network_outage === false ? "Réponse du serveur non reçue — réessayez sans modifier le ticket." : "Serveur local indisponible — reconnexion automatique…";
      void desktopOffline.refresh(true).catch(() => {});
      return Promise.reject(error);
    }
    if (desktopOffline.available() && !error.response && !desktopOffline.state().locked) {
      const path = error.config?.url || "";
      if (path.startsWith("/cash-sessions") || ((error.config?.method || "get").toLowerCase() === "get")) {
        const data = await desktopOffline.command("request", { method: (error.config?.method || "get").toUpperCase(), path, data: error.config?.data ? JSON.parse(error.config.data) : undefined });
        void desktopOffline.refresh().catch(() => {});
        return { data, status: 200, statusText: "OK", headers: {}, config: error.config };
      }
    }
    if (desktopOffline.available() && error.config && (error.response ? [401, 403].includes(error.response.status) : error.config.url !== "/sales") && error.config.headers?.["X-Easygest-Journal"] !== "1") {
      void desktopOffline.refresh(true).catch(() => {});
    }
    if (error.response?.status === 401 || (serverOnlyDesktop && remoteDenial)) {
      localStorage.removeItem("ri_token");
      if (serverOnlyDesktop) {
        localStorage.removeItem("ri_auth_cache");
        window.dispatchEvent(new Event("ri:account-denied"));
      }
      if (window.location.pathname !== "/login") {
        window.location.href = "/login";
      }
    }
    return Promise.reject(error);
  }
);

export default api;

/**
 * Calls served by the computer in front of the user, whatever central server
 * holds the data: updating EasyGest replaces the program installed here.
 */
export const localApi = axios.create();

/**
 * Same origin inside the EasyGest window (it is served by this computer);
 * otherwise the loopback address, so a page opened from the central server
 * still updates the workstation in front of the user.
 */
export function localBaseUrl(): string {
  const { hostname, origin, port } = window.location;
  if (["127.0.0.1", "::1", "[::1]", "localhost"].includes(hostname)) return `${origin}/api`;
  return `http://127.0.0.1:${port || DEFAULT_PORT}/api`;
}

localApi.interceptors.request.use((config) => {
  config.baseURL = localBaseUrl();
  if (["/settings/printers", "/settings/printers/diagnose"].includes(config.url || "")) config.timeout = 5000;
  const token = localStorage.getItem("ri_token");
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

export function formatMoney(value: number | null | undefined, currency = "FCFA"): string {
  if (value == null) return "—";
  return (
    new Intl.NumberFormat("fr-FR", {
      style: "decimal",
      maximumFractionDigits: 0,
    }).format(value) +
    " " +
    currency
  );
}

export function formatXOF(value: number | null | undefined): string {
  return formatMoney(value);
}

export function formatDate(value: string): string {
  return new Date(value).toLocaleDateString("fr-FR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
}

/** "23/07/2026 à 10:53" — used wherever the hour matters (receipts, sales). */
export function formatDateTime(value: string): string {
  const date = new Date(value);
  return `${formatDate(value)} à ${date.toLocaleTimeString("fr-FR", {
    hour: "2-digit",
    minute: "2-digit",
  })}`;
}
