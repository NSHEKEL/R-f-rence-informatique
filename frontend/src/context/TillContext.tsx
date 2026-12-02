import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import api, { getServerUrl } from "../api/client";
import type { CashSessionDetail } from "../types";
import { useAuth } from "./AuthContext";
import { apiErrorMessage } from "../lib/apiErrors";
import { createBackoffPoll } from "../lib/backoffPoll";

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
  today: CashSessionDetail | null;
  dayClosed: boolean;
  loading: boolean;
  readError: string;
  /** Sales screens are usable: till open, or the user is not a seller. */
  selling: boolean;
  refresh: () => Promise<void>;
}

const TillContext = createContext<TillState>({
  session: null,
  today: null,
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
  const [today, setToday] = useState<CashSessionDetail | null>(null);
  const [dayClosed, setDayClosed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState("");
  const sessionAccount = useRef<string | null>(null);
  const allowed = Boolean(user && can("caisse"));
  const accountKey = `${getServerUrl()}:${user?.id ?? ""}:${allowed}`;
  const account = useRef(accountKey);
  account.current = accountKey;
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const poll = useRef<ReturnType<typeof createBackoffPoll> | null>(null);

  const refresh = useCallback(async () => { await poll.current?.refresh(true); }, []);

  useEffect(() => {
    let alive = true;
    if (!allowed) {
      setSession(null);
      setToday(null);
      setDayClosed(false);
      setLoading(false);
      setLoadedFor(accountKey);
      setReadError("");
      sessionAccount.current = accountKey;
      return;
    }
    setLoading(true);
    const reader = createBackoffPoll(async () => {
      try {
        const today = await api.get<CashSessionDetail | null>("/cash-sessions/today", { timeout: 12000 });
        if (!alive || account.current !== accountKey) return;
        setSession(today.data && !today.data.closed_at ? today.data : null);
        setToday(today.data ?? null);
        setDayClosed(Boolean(today.data && today.data.closed_at));
        setReadError("");
        sessionAccount.current = accountKey;
      } catch (error) {
        if (!alive || account.current !== accountKey) return;
        const failure = error as { message?: string; response?: { data?: unknown; status?: number } };
        setReadError(apiErrorMessage(failure?.response?.data, failure?.message || "Lecture de la caisse impossible") + (failure?.response?.status ? ` (HTTP ${failure.response.status})` : ""));
        throw error;
      } finally {
        if (alive && account.current === accountKey) { setLoading(false); setLoadedFor(accountKey); }
      }
    });
    poll.current = reader;
    void reader.refresh();
    return () => { alive = false; reader.stop(); if (poll.current === reader) poll.current = null; };
  }, [allowed, accountKey]);

  const value = useMemo<TillState>(
    () => ({
      session: sessionAccount.current === accountKey ? session : null,
      today: sessionAccount.current === accountKey ? today : null,
      dayClosed: sessionAccount.current === accountKey && dayClosed,
      loading: loading || loadedFor !== accountKey || (Boolean(readError) && sessionAccount.current !== accountKey),
      readError,
      selling: user?.role !== "vendeur" || (sessionAccount.current === accountKey && session !== null),
      refresh,
    }),
    [session, today, dayClosed, loading, readError, loadedFor, accountKey, user, refresh]
  );

  return <TillContext.Provider value={value}>{children}</TillContext.Provider>;
}

export function useTill(): TillState {
  return useContext(TillContext);
}
