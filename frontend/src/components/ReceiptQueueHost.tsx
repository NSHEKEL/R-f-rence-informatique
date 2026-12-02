import { useEffect, useMemo, useState } from "react";
import axios from "axios";
import { getServerUrl } from "../api/client";
import { useAuth } from "../context/AuthContext";
import { createBackoffPoll } from "../lib/backoffPoll";
import { initializeReceiptNotifications, localReceiptQueue, RECEIPT_QUEUE_CHANGED, receiptScope, setReceiptFlusher, withReceiptLock, type ReceiptEntry } from "../lib/receiptQueue";
import AutomaticReceipt from "./AutomaticReceipt";

export default function ReceiptQueueHost() {
  const { user } = useAuth();
  const scope = receiptScope(getServerUrl(), user?.id);
  const token = localStorage.getItem("ri_token");
  const queue = useMemo(() => {
    try { return localReceiptQueue(scope); }
    catch (error) { console.error("File de tickets conservée, lecture impossible", error); return null; }
  }, [scope]);
  const [entries, setEntries] = useState<ReceiptEntry[]>([]);
  useEffect(() => {
    if (!user || !queue) return;
    initializeReceiptNotifications();
    let active = true;
    let revision = 0;
    const controller = new AbortController();
    const transport = axios.create({ baseURL: `${getServerUrl()}/api`, timeout: 15000,
      headers: { Authorization: `Bearer ${token ?? ""}`, "X-Workstation-Name": localStorage.getItem("ri_workstation_id") ?? "" }, signal: controller.signal });
    const drain = () => withReceiptLock(scope, () => queue.drain(async (payload) =>
      (await transport.post("/sales", payload)).data));
    const poll = createBackoffPoll(drain);
    const changed = () => {
      const current = ++revision;
      void queue.entries().then((rows) => { if (active && current === revision) setEntries(rows); }).catch((error) => console.error("File conservée : lecture impossible", error));
      void poll.refresh(true);
    };
    window.addEventListener(RECEIPT_QUEUE_CHANGED, changed);
    window.addEventListener("storage", changed);
    setReceiptFlusher(drain);
    setEntries([]);
    changed();
    return () => {
      active = false; controller.abort(); poll.stop(); setReceiptFlusher();
      window.removeEventListener(RECEIPT_QUEUE_CHANGED, changed);
      window.removeEventListener("storage", changed);
    };
  }, [queue, scope, user?.id, token]);
  if (!user || !queue) return null;
  return <>{entries.filter((entry) => entry.scope === scope && !entry.printStarted && entry.sale && entry.config).map((entry) =>
    <AutomaticReceipt key={entry.payload.client_id} silent sale={entry.sale!} company={entry.company ?? null} config={entry.config!} kick={entry.kick ?? []}
      beforePrint={() => withReceiptLock(`print:${entry.payload.client_id}`, async () => queue.claimPrint(entry.payload.client_id))}
      onPrinted={() => {}} onDone={() => {}} />)}</>;
}
