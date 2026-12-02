import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import axios from "axios";
import api, { getServerUrl } from "../api/client";
import { desktopOffline, type JournalState } from "../lib/desktopOffline";
import { authDenied, clearAuthCache, writeAuthCache } from "../lib/authCache";
import type { User } from "../types";
import {
  dismissRejected,
  flushPendingSales,
  pendingSales,
  pendingProducts,
  flushPendingProducts,
  rejectedSales,
  type RejectedSale,
} from "../lib/offline";

const PING_INTERVAL_MS = 15000;
const RECONNECT_BANNER_MS = 6000;

interface NetworkContextValue {
  online: boolean;
  pollingAllowed: boolean;
  serverReachable: boolean;
  workstationStatus: string;
  lastContact: string | null;
  /** Tickets recorded locally and waiting to reach the server. */
  pendingCount: number;
  justReconnected: boolean;
  syncErrors: string[];
  journal: JournalState | null;
  /** Tickets the server refused outright — kept until the cashier dismisses them. */
  rejected: RejectedSale[];
  dismissRejectedSale: (reference: string) => void;
  refresh: () => Promise<boolean>;
}

const NetworkContext = createContext<NetworkContextValue | undefined>(
  undefined
);

export function NetworkProvider({ children }: { children: ReactNode }) {
  const [online, setOnline] = useState(true);
  const [pollingAllowed, setPollingAllowed] = useState(true);
  const [serverReachable, setServerReachable] = useState(false);
  const [workstationStatus, setWorkstationStatus] = useState("");
  const [lastContact, setLastContact] = useState<string | null>(null);
  const [pendingCount, setPendingCount] = useState(pendingSales().length + pendingProducts().length);
  const [justReconnected, setJustReconnected] = useState(false);
  const [syncErrors, setSyncErrors] = useState<string[]>([]);
  const [journal, setJournal] = useState<JournalState | null>(null);
  const [rejected, setRejected] = useState<RejectedSale[]>(rejectedSales());
  const wasOnline = useRef(false);
  const refreshing = useRef<Promise<boolean> | null>(null);
  const lastAccountRefresh = useRef({ scope: "", at: 0 });
  const probeFailures = useRef({ count: 0, since: 0 });

  const applyJournal = useCallback((current: JournalState) => {
    setJournal(current);
    setOnline(current.online);
    setPollingAllowed(current.online && !current.probe_failed);
    setServerReachable(current.server_reachable ?? current.online);
    setPendingCount(current.pending.length + pendingProducts().length);
    setSyncErrors(current.pending.filter((row) => row.reason).map((row) => `${row.reference} : ${row.reason}`));
    if (current.online && !wasOnline.current) {
      setJustReconnected(true);
      window.setTimeout(() => setJustReconnected(false), RECONNECT_BANNER_MS);
    }
    if (current.last_contact) setLastContact(current.last_contact);
    if (current.revoked) {
      localStorage.removeItem("ri_token");
      clearAuthCache();
      window.dispatchEvent(new Event("ri:account-denied"));
    }
    wasOnline.current = current.online;
  }, []);

  const sync = useCallback(async () => {
    const result = await flushPendingSales();
    const products = await flushPendingProducts();
    setPendingCount(pendingSales().length + pendingProducts().length);
    setRejected(rejectedSales());
    setSyncErrors([...pendingSales().filter((entry) => entry.reason).map((entry) => `${entry.snapshot.reference} : ${entry.reason}`), ...pendingProducts().filter((entry) => entry.reason).map((entry) => `${entry.payload.sku} : ${entry.reason}`)]);
    if (result.synced > 0 || products.synced > 0) {
      window.dispatchEvent(new Event("ri:synced"));
    }
  }, []);

  const refreshOnlineAccount = useCallback(async () => {
    const token = localStorage.getItem("ri_token");
    const target = getServerUrl();
    try {
      if (!token || JSON.parse(localStorage.getItem("ri_auth_cache") || "{}").token !== token) return;
      const scope = JSON.stringify([target, token]);
      if (lastAccountRefresh.current.scope === scope && Date.now() - lastAccountRefresh.current.at < 60000) {
        await sync();
        return;
      }
      lastAccountRefresh.current = { scope, at: Date.now() };
      const [account, permissions] = await Promise.all([api.get<User>("/auth/me"), api.get<{ allowed: string[] }>("/permissions/me")]);
      if (localStorage.getItem("ri_token") !== token || getServerUrl() !== target) return;
      writeAuthCache(token, account.data, permissions.data.allowed);
      window.dispatchEvent(new Event("ri:account-validated"));
      await sync();
    } catch (error) {
      if (localStorage.getItem("ri_token") === token && getServerUrl() === target && authDenied(error)) {
        localStorage.removeItem("ri_token");
        clearAuthCache();
        window.dispatchEvent(new Event("ri:account-denied"));
      }
    }
  }, [sync]);

  const performRefresh = useCallback(async () => {
    if (desktopOffline.available()) {
      try {
        const current = await desktopOffline.refresh();
        if (!desktopOffline.available()) return wasOnline.current;
        applyJournal(current);
        if (current.synced) window.dispatchEvent(new Event("ri:synced"));
        if (desktopOffline.writesEnabled !== false && current.online && !current.locked) {
          const token = localStorage.getItem("ri_token");
          const account = await desktopOffline.command<{ access_token: string }>("account");
          if (localStorage.getItem("ri_token") === token) localStorage.setItem("ri_token", account.access_token);
          void flushPendingProducts().then((products) => {
            if (products.synced) window.dispatchEvent(new Event("ri:synced"));
            setPendingCount(desktopOffline.state().pending.length + pendingProducts().length);
          }).catch(() => {});
        } else if (current.online && !current.probe_failed && !current.revoked && current.pending.length === 0) {
          await refreshOnlineAccount();
        }
        return current.online;
      } catch { /* a local-store error is surfaced at checkout, never acknowledged as a sale */ }
      return wasOnline.current;
    }
    const target = getServerUrl();
    let reachable = false;
    try {
      const { data } = await axios.get(`${target}/api/health`, { timeout: 12000 });
      if (target !== getServerUrl()) return wasOnline.current;
      const authorized = !data.workstation_status || data.workstation_status === "approved";
      reachable = data.status === "ok" && data.app === "EasyGest" && authorized;
      probeFailures.current = { count: 0, since: 0 };
      setPollingAllowed(reachable);
      setServerReachable(data.status === "ok" && data.app === "EasyGest");
      setWorkstationStatus(data.workstation_status || "");
      if (data.status === "ok" && data.app === "EasyGest") setLastContact(new Date().toISOString());
    } catch {
      if (target !== getServerUrl()) return wasOnline.current;
      reachable = false;
      setPollingAllowed(false);
      const failure = probeFailures.current;
      if (!failure.count) failure.since = Date.now();
      failure.count++;
      if (failure.count < 3 || Date.now() - failure.since < 15000) return wasOnline.current;
      setServerReachable(false);
    }
    setOnline(reachable);
    if (reachable && !wasOnline.current) {
      setJustReconnected(true);
      window.setTimeout(() => setJustReconnected(false), RECONNECT_BANNER_MS);
    }
    if (reachable) await refreshOnlineAccount();
    wasOnline.current = reachable;
    return reachable;
  }, [refreshOnlineAccount, applyJournal]);

  const refresh = useCallback(() => {
    if (refreshing.current) return refreshing.current;
    const pending = performRefresh().finally(() => {
      if (refreshing.current === pending) refreshing.current = null;
    });
    refreshing.current = pending;
    return pending;
  }, [performRefresh]);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, desktopOffline.available() ? 2000 : PING_INTERVAL_MS);
    const onQueueChange = () => {
      if (desktopOffline.available()) {
        applyJournal(desktopOffline.state());
        return;
      }
      setPendingCount(pendingSales().length + pendingProducts().length);
      setRejected(rejectedSales());
      setSyncErrors([...pendingSales().filter((entry) => entry.reason).map((entry) => `${entry.snapshot.reference} : ${entry.reason}`), ...pendingProducts().filter((entry) => entry.reason).map((entry) => `${entry.payload.sku} : ${entry.reason}`)]);
    };
    const onTransport = () => {
      if (desktopOffline.available()) void desktopOffline.refresh(true).catch(() => {});
      else void refresh();
    };
    window.addEventListener("online", onTransport);
    window.addEventListener("offline", onTransport);
    window.addEventListener("ri:queue", onQueueChange);
    const onJournal = () => { if (desktopOffline.available()) applyJournal(desktopOffline.state()); };
    window.addEventListener("ri:offline-state", onJournal);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("online", onTransport);
      window.removeEventListener("offline", onTransport);
      window.removeEventListener("ri:queue", onQueueChange);
      window.removeEventListener("ri:offline-state", onJournal);
    };
  }, [refresh, applyJournal]);

  return (
    <NetworkContext.Provider
      value={{
        online,
        pollingAllowed,
        serverReachable,
        workstationStatus,
        lastContact,
        pendingCount,
        justReconnected,
        syncErrors,
        journal,
        rejected,
        dismissRejectedSale: (reference: string) => {
          dismissRejected(reference);
          setRejected(rejectedSales());
        },
        refresh,
      }}
    >
      {children}
    </NetworkContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useNetwork() {
  const ctx = useContext(NetworkContext);
  if (!ctx) throw new Error("useNetwork must be used within NetworkProvider");
  return ctx;
}
