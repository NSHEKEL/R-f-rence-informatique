import type { SalePayload } from "./offline";

type AttemptStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function createServerCheckout(storage: AttemptStorage, scope: string) {
  const key = "ri_server_checkout:" + encodeURIComponent(scope);
  function read(): SalePayload | null {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const payload = JSON.parse(raw);
    if (!payload?.client_id || !Array.isArray(payload.items) || !payload.items.length) {
      throw new Error("Ticket envoyé illisible : vérification serveur nécessaire. Ne ressaisissez pas la vente.");
    }
    return payload;
  }
  return {
    hasPending: () => { try { return storage.getItem(key) !== null; } catch { return true; } },
    async send<T>(payload: SalePayload | undefined, post: (original: SalePayload) => Promise<T>): Promise<T> {
      let original = read();
      if (!original) {
        if (!payload?.client_id || !payload.items.length) throw new Error("Le panier est vide.");
        const body = JSON.stringify(payload);
        storage.setItem(key, body);
        original = JSON.parse(body) as SalePayload;
      }
      try {
        const result = await post(original);
        storage.removeItem(key);
        return result;
      } catch (error) {
        const status = (error as { response?: { status?: number } }).response?.status;
        if (status && status >= 400 && status < 500 && ![401, 403, 408].includes(status)) storage.removeItem(key);
        throw error;
      }
    },
  };
}
