import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import api from "../api/client";
import { useAuth } from "./AuthContext";
import { useNetwork } from "./NetworkContext";
import { createBackoffPoll } from "../lib/backoffPoll";

/** How fast a change made on another workstation shows up here. */
const POLL_INTERVAL_MS = 4000;

interface SyncContextValue {
  /** Revision of the shared database; bumps on every write, anywhere. */
  version: number;
  catalogueVersion: number;
  productIds: number[] | null;
}

const SyncContext = createContext<SyncContextValue>({ version: 0, catalogueVersion: 0, productIds: null });

export function SyncProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const { pollingAllowed } = useNetwork();
  const [version, setVersion] = useState(0);
  const [catalogueVersion, setCatalogueVersion] = useState(0);
  const [productIds, setProductIds] = useState<number[] | null>(null);
  const catalogueCursor = useRef(0);
  const [localVersion, setLocalVersion] = useState(0);

  useEffect(() => {
    const updated = () => setLocalVersion((value) => value + 1);
    window.addEventListener("ri:queue", updated);
    return () => window.removeEventListener("ri:queue", updated);
  }, []);

  useEffect(() => {
    if (!user?.id || !pollingAllowed) return;
    let cancelled = false;
    let catalogueTurn = true;

    const reader = createBackoffPoll(async () => {
      const catalogueRequest = catalogueTurn;
      const res = await api.get<{ version: number; product_ids?: number[] | null }>(catalogueRequest ? `/sync/version?scope=catalogue&since=${catalogueCursor.current}` : "/sync/version");
      catalogueTurn = !catalogueTurn;
      if (!cancelled) {
        if (!catalogueRequest) setVersion(res.data.version);
        if (catalogueRequest && res.data.version !== catalogueCursor.current) {
          setProductIds(res.data.product_ids ?? null);
          catalogueCursor.current = res.data.version;
          setCatalogueVersion(res.data.version);
        }
      }
    }, POLL_INTERVAL_MS);
    const poll = () => void reader.refresh();

    poll();
    window.addEventListener("ri:synced", poll);
    return () => {
      cancelled = true;
      reader.stop();
      window.removeEventListener("ri:synced", poll);
    };
  }, [user?.id, pollingAllowed]);

  return (
    <SyncContext.Provider value={{ version: version + localVersion, catalogueVersion, productIds }}>{children}</SyncContext.Provider>
  );
}

/**
 * Screens call this to reload when any workstation changed the data:
 * `useEffect(() => { load(); }, [load, version])`.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function useSyncVersion(): number {
  return useContext(SyncContext).version;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useCatalogueVersion(): number {
  const { catalogueVersion } = useContext(SyncContext);
  return catalogueVersion;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useCatalogueChanges() {
  const { catalogueVersion, productIds } = useContext(SyncContext);
  return { version: catalogueVersion, productIds };
}
