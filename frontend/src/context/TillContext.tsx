import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import api from "../api/client";
import type { CashSessionDetail } from "../types";
import { useAuth } from "./AuthContext";
import { apiErrorMessage } from "../lib/apiErrors";

/**
 * State of the cashier's till.
 *
 * Selling — and even looking at the articles on sale — requires an open till,
 * so the whole application needs to know whether this user opened theirs.
 * Only sellers stand at the counter: the administrator and the stock manager
 * keep their screens whatever the till does.
 */
interface TillState {
  session: CashSessionDetail | null;
  dayClosed: boolean;
  loading: boolean;
  readError: string;
  /** Sales screens are usable: till open, or the user is not a seller. */
  selling: boolean;
  refresh: () => Promise<void>;
}

const TillContext = createContext<TillState>({
  session: null,
  dayClosed: false,
  loading: true,
  readError: "",
  selling: false,
  refresh: async () => undefined,
});

/** Pages a cashier only reaches with an open till. */
export const TILL_GATED = new Set([
  "vente_nouvelle",
  "ventes",
  "produits",
  "inventaire",
  "retours",
  "proformas",
]);

export function TillProvider({ children }: { children: React.ReactNode }) {
  const { user, can } = useAuth();
  const [session, setSession] = useState<CashSessionDetail | null>(null);
  const [dayClosed, setDayClosed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState("");
  const sessionAccount = useRef<string | null>(null);
  const accountKey = `${user?.id ?? ""}:${can("caisse")}`;
  const account = useRef(accountKey);
  account.current = accountKey;
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const reading = useRef(new Set<string>());

  const refresh = useCallback(async () => {
    if (!user || !can("caisse")) {
      setSession(null);
      setDayClosed(false);
      setLoading(false);
      setLoadedFor(accountKey);
      setReadError("");
      sessionAccount.current = accountKey;
      return;
    }
    if (reading.current.has(accountKey)) return;
    reading.current.add(accountKey);
    try {
      const [open, today] = await Promise.all([
        api.get<CashSessionDetail | null>("/cash-sessions/current"),
        api.get<CashSessionDetail | null>("/cash-sessions/today"),
      ]);
      if (account.current !== accountKey) return;
      setSession(open.data ?? null);
      setDayClosed(Boolean(today.data && today.data.closed_at));
      setReadError("");
      sessionAccount.current = accountKey;
    } catch (error) {
      if (account.current !== accountKey) return;
      const failure = error as { message?: string; response?: { data?: unknown; status?: number } };
      setReadError(apiErrorMessage(failure?.response?.data, failure?.message || "Lecture de la caisse impossible") + (failure?.response?.status ? ` (HTTP ${failure.response.status})` : ""));
    } finally {
      reading.current.delete(accountKey);
      if (account.current === accountKey) { setLoading(false); setLoadedFor(accountKey); }
    }
  }, [user, can, accountKey]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 60000);
    const changed = () => void refresh();
    window.addEventListener("ri:offline-state", changed);
    return () => { window.clearInterval(timer); window.removeEventListener("ri:offline-state", changed); };
  }, [refresh]);

  useEffect(() => {
    if (!readError) return;
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => window.clearInterval(timer);
  }, [readError, refresh]);

  const value = useMemo<TillState>(
    () => ({
      session: sessionAccount.current === accountKey ? session : null,
      dayClosed: sessionAccount.current === accountKey && dayClosed,
      loading: loading || loadedFor !== accountKey || (Boolean(readError) && sessionAccount.current !== accountKey),
      readError,
      selling: user?.role !== "vendeur" || (sessionAccount.current === accountKey && session !== null),
      refresh,
    }),
    [session, dayClosed, loading, readError, loadedFor, accountKey, user, refresh]
  );

  return <TillContext.Provider value={value}>{children}</TillContext.Provider>;
}

export function useTill(): TillState {
  return useContext(TillContext);
}
