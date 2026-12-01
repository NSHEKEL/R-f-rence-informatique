import type { SalePayload } from "./offline";

type AttemptStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function createServerCheckout<Draft = unknown>(storage: AttemptStorage, scope: string) {
  const key = "ri_server_checkout:" + encodeURIComponent(scope);
  function read(): { payload: SalePayload; draft?: Draft } | null {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const record = JSON.parse(raw);
    const payload = record?.payload ?? record;
    if (!payload?.client_id || !Array.isArray(payload.items) || !payload.items.length) {
      throw new Error("Ticket envoyé illisible : vérification serveur nécessaire. Ne ressaisissez pas la vente.");
    }
    return { payload, draft: record?.payload ? record.draft : undefined };
  }
  return {
    hasPending: () => { try { return storage.getItem(key) !== null; } catch { return true; } },
    async send<T>(payload: SalePayload | undefined, post: (original: SalePayload) => Promise<T>, recovery?: { draft?: Draft; restore: (original: SalePayload, draft: Draft | undefined) => void | Promise<void> }): Promise<T> {
      let original = read();
      const replaying = original !== null;
      if (!original) {
        if (!payload?.client_id || !payload.items.length) throw new Error("Le panier est vide.");
        const body = JSON.stringify({ payload, draft: recovery?.draft });
        storage.setItem(key, body);
        original = JSON.parse(body) as { payload: SalePayload; draft?: Draft };
      }
      try {
        const result = await post(original.payload);
        storage.removeItem(key);
        return result;
      } catch (error) {
        const response = (error as { response?: { status?: number; data?: { detail?: unknown; code?: string } } }).response;
        const status = response?.status;
        const detail = String(response?.data?.detail);
        const licenseRefused = status === 403 && [
          "Votre licence EasyGest",
          "Cette installation d'EasyGest a été révoquée.",
          "EasyGest n'a pas pu vérifier votre licence",
        ].some((message) => detail.startsWith(message));
        const actionRefused = status === 403 && [
          "Vous n'avez pas le droit de modifier le prix de vente",
          "Vous n'avez pas le droit d'enregistrer une vente cadeau",
        ].includes(detail);
        const firstLicenseRefusal = licenseRefused && !replaying;
        const definitive = firstLicenseRefusal || actionRefused || (status && status >= 400 && status < 500 && ![401, 403, 408, 425, 429].includes(status));
        if (definitive && (firstLicenseRefusal || recovery)) {
          if (!firstLicenseRefusal && recovery) await recovery.restore(original.payload, original.draft);
          storage.removeItem(key);
        }
        throw error;
      }
    },
  };
}
