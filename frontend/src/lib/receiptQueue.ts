import type { SalePayload } from "./offline";
import type { CompanySettings, ReceiptPrinterConfig, Sale } from "../types";
import { durableReceiptStorage, type ReceiptStorage } from "./receiptStorage";

export const RECEIPT_QUEUE_PREFIX = "ri_receipt_queue:";
export const RECEIPT_QUEUE_CHANGED = "receipt-queue-changed";
export interface ReceiptEntry {
  scope: string;
  payload: SalePayload;
  sale?: Sale;
  company?: CompanySettings | null;
  config?: ReceiptPrinterConfig;
  kick?: number[];
  created: number;
  state: "pending" | "confirmed" | "refused" | "reviewed";
  printStarted?: string;
  reason?: string;
  official?: { id: number; reference: string };
  legacy?: unknown;
}
type LegacyStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type QueueStorage = LegacyStorage & Pick<Storage, "key" | "length">;
let order = 0;

function adapt(storage: QueueStorage | ReceiptStorage): ReceiptStorage {
  if ("keys" in storage) return storage;
  return {
    keys: async () => Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter((key): key is string => key !== null),
    getItem: async (key) => storage.getItem(key),
    compareAndSwap: async (key, before, after) => {
      if (storage.getItem(key) !== before) return false;
      storage.setItem(key, after);
      if (storage.getItem(key) !== after) throw new Error("Ticket non conservé.");
      return true;
    },
  };
}
export function receiptScope(server: string, userId: number | undefined) { return JSON.stringify([server, userId]); }
export function provisionalReference(clientId: string) {
  let left = 2166136261, right = 2654435769;
  for (let i = 0; i < clientId.length; i++) {
    left = Math.imul(left ^ clientId.charCodeAt(i), 16777619);
    right = Math.imul(right ^ clientId.charCodeAt(i), 2246822519);
  }
  const hash = (left >>> 0) * 1048576 + (right >>> 12);
  return `T-${(hash % Math.pow(36, 10)).toString(36).toUpperCase().padStart(10, "0")}`;
}
export async function receiptEntries(storage: QueueStorage | ReceiptStorage, scope?: string): Promise<ReceiptEntry[]> {
  const disk = adapt(storage), entries: ReceiptEntry[] = [];
  for (const key of await disk.keys()) {
    if (!key.startsWith(RECEIPT_QUEUE_PREFIX)) continue;
    const raw = await disk.getItem(key);
    if (!raw) continue;
    const entry = JSON.parse(raw) as ReceiptEntry;
    if (!entry.payload?.client_id || !Array.isArray(entry.payload.items)) throw new Error("File de tickets illisible : original conservé.");
    if (!scope || entry.scope === scope) entries.push(entry);
  }
  return entries.sort((a, b) => a.created - b.created || a.payload.client_id.localeCompare(b.payload.client_id));
}
export function createReceiptQueue(storage: QueueStorage | ReceiptStorage, scope: string, changed: () => void = () => {}, legacyStorage?: LegacyStorage) {
  const disk = adapt(storage);
  const keyOf = (id: string) => RECEIPT_QUEUE_PREFIX + encodeURIComponent(scope) + ":" + encodeURIComponent(id);
  async function insert(entry: ReceiptEntry) {
    const json = JSON.stringify(entry), key = keyOf(entry.payload.client_id);
    if (await disk.compareAndSwap(key, null, json)) { changed(); return JSON.parse(json) as ReceiptEntry; }
    return JSON.parse((await disk.getItem(key))!) as ReceiptEntry;
  }
  async function mutate(id: string, update: (entry: ReceiptEntry) => ReceiptEntry | null): Promise<boolean> {
    const key = keyOf(id);
    for (;;) {
      const raw = await disk.getItem(key);
      if (!raw) return false;
      const entry = update(JSON.parse(raw) as ReceiptEntry);
      if (!entry) return false;
      if (await disk.compareAndSwap(key, raw, JSON.stringify(entry))) { changed(); return true; }
    }
  }
  const legacyDisk = legacyStorage ?? ("removeItem" in storage ? storage : undefined);
  async function migrate() {
    const legacyKey = "ri_server_checkout:" + encodeURIComponent(scope), raw = legacyDisk?.getItem(legacyKey);
    if (!raw) return;
    const record = JSON.parse(raw), payload = record.payload ?? record;
    if (!payload.client_id || !payload.items?.length) throw new Error("Ancien ticket illisible : original conservé.");
    await insert({ scope, payload, legacy: record, created: 0, state: "pending", reason: "Ticket migré : résultat précédent incertain." });
    if (legacyDisk?.getItem(legacyKey) === raw) legacyDisk.removeItem(legacyKey);
  }
  let ready: Promise<void> | undefined;
  const initialize = () => ready ??= migrate();
  let running: Promise<void> | undefined;
  return {
    async entries() { await initialize(); return receiptEntries(disk, scope); },
    async enqueue(entry: Omit<ReceiptEntry, "scope" | "created" | "state">) {
      if (!entry.payload.client_id || !entry.payload.items.length) throw new Error("Ticket vide.");
      const snapshot = JSON.parse(JSON.stringify({ ...entry, scope, created: Date.now() * 1000 + order++ % 1000, state: "pending" })) as ReceiptEntry;
      await initialize();
      return insert(snapshot);
    },
    async claimPrint(id: string) {
      await initialize();
      return mutate(id, (entry) => entry.printStarted ? null : { ...entry, printStarted: new Date().toISOString() });
    },
    async update(id: string, patch: Partial<Pick<ReceiptEntry, "state" | "reason">>) {
      await initialize();
      return mutate(id, (entry) => ({ ...entry, ...patch }));
    },
    async confirm(id: string, official: { id: number; reference: string }) {
      await initialize();
      return mutate(id, (entry) => ({ ...entry, state: "confirmed", official, reason: undefined }));
    },
    drain(post: (payload: SalePayload) => Promise<{ id: number; reference: string }>) {
      if (running) return running;
      running = (async () => {
        await initialize();
        for (;;) {
          const entry = (await receiptEntries(disk, scope)).find((row) => row.state === "pending");
          if (!entry) return;
          try {
            const official = await post(entry.payload);
            await mutate(entry.payload.client_id, (latest) => ({ ...latest, state: "confirmed", official, reason: undefined }));
          } catch (error) {
            const response = (error as { response?: { status?: number; data?: { detail?: unknown } } }).response;
            const status = response?.status;
            if (status && status >= 400 && status < 500 && ![401, 408, 425, 429].includes(status)) {
              const detail = response?.data?.detail ?? `HTTP ${status}`;
              await mutate(entry.payload.client_id, (latest) => ({ ...latest, state: "refused", reason: typeof detail === "string" ? detail : JSON.stringify(detail) }));
              continue;
            }
            throw error;
          }
        }
      })().finally(() => { running = undefined; });
      return running;
    },
  };
}

let channel: BroadcastChannel | undefined;
export function initializeReceiptNotifications() {
  if (!channel && typeof BroadcastChannel !== "undefined") {
    channel = new BroadcastChannel("easygest-receipts");
    channel.onmessage = () => window.dispatchEvent(new Event(RECEIPT_QUEUE_CHANGED));
  }
}
export function notifyReceiptQueue() {
  window.dispatchEvent(new Event(RECEIPT_QUEUE_CHANGED));
  initializeReceiptNotifications();
  channel?.postMessage("changed");
}
const queues = new Map<string, ReturnType<typeof createReceiptQueue>>();
export function localReceiptQueue(scope: string) {
  if (!queues.has(scope)) queues.set(scope, createReceiptQueue(durableReceiptStorage(), scope, notifyReceiptQueue, localStorage));
  return queues.get(scope)!;
}
export async function withReceiptLock<T>(name: string, job: () => Promise<T>): Promise<T> {
  if (navigator.locks) return navigator.locks.request(`easygest-receipts:${name}`, job);
  return job();
}

let flush: (() => Promise<void>) | undefined;
export function setReceiptFlusher(callback?: () => Promise<void>) { flush = callback; }
export async function flushReceipts() { await flush?.(); }
