/**
 * Native printer sharing between the shop's workstations (LAN only).
 *
 * The shop server hands one key to the administrators; every workstation
 * copies it into its own local service and uses it to print on the other
 * workstations. The server only keeps the directory of who shares what —
 * printing itself travels directly from one workstation to the other, so it
 * keeps working while the server is off, using the last directory seen.
 */
import axios from "axios";
import api, { localApi, localBaseUrl, getServerUrl } from "../api/client";

/** After a server takeover the configured address keeps answering but locked:
 * ask once where the new principal lives and repoint — same rule the main
 * client follows, applied to the interception-free sharing calls. */
async function followServerMove(): Promise<void> {
  try {
    const base = getServerUrl() || window.location.origin;
    const probe = await axios.get<{ moved: boolean; new_server: string }>(`${base}/api/network/failover/moved`, { timeout: 4000 });
    if (probe.data?.moved && probe.data.new_server) {
      const { setServerUrl } = await import("../api/client");
      setServerUrl(probe.data.new_server);
    }
  } catch {
    /* pas de bascule connue */
  }
}

/** Calls to the shop server that must never trigger the global logout handler:
 * a missing pairing key is a normal state here, not an expired session. */
function serverDirect() {
  const client = axios.create({ baseURL: `${getServerUrl()}/api`, timeout: 8000 });
  const token = localStorage.getItem("ri_token");
  if (token) client.defaults.headers.common.Authorization = `Bearer ${token}`;
  return client;
}

export interface SharedPrinterInfo {
  name: string;
  kind: string;
  status?: string;
  shared?: boolean;
  busy?: boolean;
  jobs_waiting?: number;
}

export interface DirectoryPoste {
  ip: string;
  station: string;
  hostname: string;
  port: number;
  printers: { name: string; kind: string }[];
  updated: number;
  stale: boolean;
}

export interface RemoteTarget {
  ip: string;
  port: number;
  station: string;
  printer: string;
}

const KEY_CACHE = "eg_printshare_key";
const DIRECTORY_CACHE = "eg_printshare_directory";
const CONFIGURED_FLAG = "eg_printshare_configured";
const SEPARATOR = " @ ";

export function remoteLabel(printer: string, station: string): string {
  return `${printer}${SEPARATOR}${station}`;
}

/** Splits a configured printer name into its remote target, when remote. */
export function parseRemotePrinter(value: string, postes: DirectoryPoste[]): RemoteTarget | null {
  const trimmed = (value || "").trim();
  if (!trimmed.includes(SEPARATOR)) return null;
  const [printer, station] = trimmed.split(SEPARATOR).map((part) => part.trim());
  if (!printer || !station) return null;
  const poste = postes.find(
    (entry) =>
      (entry.station || "").trim().toLowerCase() === station.toLowerCase() ||
      (entry.hostname || "").trim().toLowerCase() === station.toLowerCase()
  );
  if (!poste) return null;
  if (!poste.printers.some((entry) => entry.name === printer)) return null;
  return { ip: poste.ip, port: poste.port, station: poste.station || station, printer };
}

export function cachedKey(): string {
  try {
    return localStorage.getItem(KEY_CACHE) || "";
  } catch {
    return "";
  }
}

/** Fetch the shop key from the server (admin session) and install it locally. */
export async function ensureShareSetup(): Promise<{ ok: boolean; message: string }> {
  try {
    const { data } = await api.get("/printshare/server-key");
    const key = String(data?.key || "");
    if (!key) return { ok: false, message: "Le serveur n'a pas remis de clé de partage." };
    await localApi.post("/printshare/config", { key });
    try {
      localStorage.setItem(KEY_CACHE, key);
      localStorage.setItem(CONFIGURED_FLAG, "1");
    } catch {
      /* stockage indisponible : non bloquant */
    }
    return { ok: true, message: "Partage activé sur ce poste." };
  } catch (error) {
    if (axios.isAxiosError(error) && error.response?.status === 403) {
      return { ok: false, message: "La clé de partage est réservée aux administrateurs — connectez-vous avec un compte administrateur pour activer le partage." };
    }
    return { ok: false, message: "Activation impossible : " + (axios.isAxiosError(error) ? error.message : String(error)) };
  }
}

export function shareConfigured(): boolean {
  try {
    return localStorage.getItem(CONFIGURED_FLAG) === "1" && !!cachedKey();
  } catch {
    return false;
  }
}

/** This workstation's printers with their live share state (local service). */
export async function localSharedPrinters(): Promise<{ printers: SharedPrinterInfo[]; key_configured: boolean; hostname?: string; port?: number; lan_ips?: string[] }> {
  const { data } = await localApi.get("/printshare/printers");
  return data;
}

export async function setPrinterShared(name: string, shared: boolean): Promise<void> {
  const { printers } = await localSharedPrinters();
  const flags: Record<string, boolean> = {};
  printers.forEach((printer) => {
    flags[printer.name] = printer.name === name ? shared : !!printer.shared;
  });
  await localApi.post("/printshare/config", { shared: flags });
}

/** Publish this workstation's shared printers into the server directory. */
export async function announceNow(): Promise<boolean> {
  const key = cachedKey();
  if (!key) return false;
  try {
    const local = await localSharedPrinters();
    const shared = local.printers.filter((printer) => printer.shared);
    if (shared.length === 0) return false;
    const port = local.port || Number(new URL(localBaseUrl()).port) || 8000;
    const lanIp = (local.lan_ips || [])[0] || "";
    await serverDirect().post(
      "/printshare/announce",
      {
        station: local.hostname || "",
        hostname: local.hostname || "",
        ip: lanIp,
        port,
        printers: shared.map((printer) => ({ name: printer.name, kind: printer.kind || "" })),
      },
      { headers: { "X-Printshare-Key": key } }
    );
    return true;
  } catch {
    await followServerMove();
    return false;
  }
}

/** Last known directory, read synchronously — used on the print path, where
 * awaiting a network round-trip per ticket would slow the counter down. */
export function cachedDirectory(): DirectoryPoste[] {
  try {
    const cached = JSON.parse(localStorage.getItem(DIRECTORY_CACHE) || "null");
    return cached?.postes || [];
  } catch {
    return [];
  }
}

/** Directory of shared printers; falls back on the last copy when the server is off. */
export async function fetchDirectory(): Promise<{ postes: DirectoryPoste[]; offline: boolean }> {
  const key = cachedKey();
  try {
    const { data } = await serverDirect().get("/printshare/directory", {
      headers: key ? { "X-Printshare-Key": key } : {},
    });
    const postes = (data?.postes || []) as DirectoryPoste[];
    try {
      localStorage.setItem(DIRECTORY_CACHE, JSON.stringify({ at: Date.now(), postes }));
    } catch {
      /* non bloquant */
    }
    return { postes, offline: false };
  } catch {
    try {
      const cached = JSON.parse(localStorage.getItem(DIRECTORY_CACHE) || "null");
      if (cached?.postes) {
        return { postes: cached.postes.map((poste: DirectoryPoste) => ({ ...poste, stale: true })), offline: true };
      }
    } catch {
      /* pas de cache */
    }
    return { postes: [], offline: true };
  }
}

export interface RemotePrintResult {
  state: "done" | "error" | "uncertain";
  message: string;
}

interface JobStatus {
  status: string;
  error?: string;
}

function jobOutcome(job: JobStatus, target: RemoteTarget): RemotePrintResult | null {
  if (job.status === "done") {
    return { state: "done", message: `Ticket imprimé sur ${target.printer} (${target.station}).` };
  }
  if (job.status === "error") {
    return { state: "error", message: `Impression refusée sur ${target.station} : ${job.error || "erreur inconnue"}. La vente reste enregistrée.` };
  }
  if (job.status === "uncertain") {
    return { state: "uncertain", message: `Résultat incertain sur ${target.station} : le ticket a peut-être déjà été imprimé. Vérifiez le papier avant toute réimpression.` };
  }
  return null;
}

/**
 * Send a receipt (lines payload) to the owning workstation and follow what
 * becomes of it. The job identifier is unique per sale attempt: resubmitting
 * it never prints twice, it answers with the state of the first attempt.
 * A network cut after submission leaves the outcome unknown — reported as
 * "uncertain", never retried silently.
 */
export async function submitRemoteJob(
  target: RemoteTarget,
  jobId: string,
  payload: { lines: unknown[]; cut: boolean; kick?: number[]; copies?: number; line_spacing?: number }
): Promise<RemotePrintResult> {
  const key = cachedKey();
  const base = `http://${target.ip}:${target.port}`;
  const client = axios.create({ timeout: 8000 });
  const headers = { "X-Printshare-Key": key, "Content-Type": "application/json" };
  let submitted = false;
  try {
    await client.post(
      `${base}/api/printshare/jobs`,
      {
        job_id: jobId,
        printer: target.printer,
        requester: window.location.hostname || "poste",
        lines: payload.lines,
        cut: payload.cut,
        kick: payload.kick || [],
        copies: payload.copies || 1,
        line_spacing: payload.line_spacing,
      },
      { headers }
    );
    submitted = true;
  } catch (error) {
    if (axios.isAxiosError(error) && error.response) {
      const detail = (error.response.data as { detail?: string })?.detail;
      return { state: "error", message: `Impression refusée par ${target.station} : ${detail || error.message}. La vente reste enregistrée.` };
    }
    // No answer at all: the job may never have arrived — the workstation is
    // unreachable, the ticket is NOT printed, retrying later is safe.
    return { state: "error", message: `Poste ${target.station} injoignable (${target.ip}) — le ticket n'a pas été imprimé. Vérifiez que le poste est allumé et réessayez.` };
  }

  // Follow the job for a few seconds: printing is fast when all goes well.
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    try {
      const { data } = await client.get<JobStatus>(`${base}/api/printshare/jobs/${jobId}`, { headers });
      const outcome = jobOutcome(data, target);
      if (outcome) return outcome;
    } catch {
      // The network dropped after the job was accepted: impossible to know
      // whether the ticket came out — never reprint automatically.
      return { state: "uncertain", message: `Connexion perdue avec ${target.station} pendant l'impression. Résultat incertain : vérifiez le papier avant toute réimpression.` };
    }
    await new Promise((resolve) => setTimeout(resolve, 700));
  }
  void submitted;
  return { state: "uncertain", message: `Le poste ${target.station} n'a pas confirmé l'impression à temps. Résultat incertain : vérifiez le papier avant toute réimpression.` };
}

/** Jobs received by this workstation's own service, for the queue display. */
export async function localJobs(): Promise<{ jobs: JobStatus[] & { job_id: string; printer: string; requester: string; created: number }[]; busy: string[] }> {
  const { data } = await localApi.get("/printshare/jobs?limit=30");
  return data;
}

let loopStarted = false;

/** Periodic announcement of this poste's shared printers, once per app run. */
export function startShareLoop(): void {
  if (loopStarted) return;
  loopStarted = true;
  const tick = () => {
    if (shareConfigured()) {
      // Even a poste sharing nothing must follow a server takeover:
      // the locked former server still answers directory reads, so without
      // this probe the poste would keep its stale printer list forever.
      void followServerMove();
      void announceNow();
      // The print path reads the cached copy: keep it fresh while the app
      // runs so a printer that moves or appears is reachable within minutes.
      void fetchDirectory();
    }
  };
  setTimeout(tick, 5000);
  window.setInterval(tick, 120_000);
}
