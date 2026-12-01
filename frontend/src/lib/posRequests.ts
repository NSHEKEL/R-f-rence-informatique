import axios from "axios";
import api from "../api/client";
import type { Product } from "../types";

const lookups = new Map<string, Promise<Product>>();

export function lookupPosCode(code: string): Promise<Product> {
  const pending = lookups.get(code);
  if (pending) return pending;
  const request = lookup(code).finally(() => { if (lookups.get(code) === request) lookups.delete(code); });
  lookups.set(code, request);
  return request;
}

async function lookup(code: string): Promise<Product> {
  for (let attempt = 0; ; attempt++) {
    try {
      return (await api.get<Product>(`/products/by-code/${encodeURIComponent(code)}`, { timeout: 1500, headers: { "X-Easygest-POS": "1" } })).data;
    } catch (error) {
      const status = axios.isAxiosError(error) ? error.response?.status : undefined;
      if (attempt >= 1 || !axios.isAxiosError(error) || (status && status < 500)) throw error;
      await new Promise((resolve) => window.setTimeout(resolve, 200 * (attempt + 1)));
    }
  }
}

export function startCheckoutRecovery(send: () => Promise<void>, pending: () => boolean) {
  let stopped = false;
  let timer: number;
  async function retry() {
    if (stopped || !pending()) return;
    try { await send(); } catch {} finally {
      if (!stopped && pending()) timer = window.setTimeout(() => void retry(), 5000);
    }
  }
  timer = window.setTimeout(() => void retry(), 5000);
  return () => { stopped = true; window.clearTimeout(timer); };
}
