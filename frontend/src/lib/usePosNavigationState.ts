import { useCallback, useMemo, useSyncExternalStore, type SetStateAction } from "react";

let activeScope = "";
const records = new Map<string, { value: unknown; listeners: Set<() => void> }>();

export function usePosNavigationState<T>(scope: string, name: string, initial: T | (() => T)) {
  const record = useMemo(() => {
    if (activeScope !== scope) {
      records.clear();
      activeScope = scope;
    }
    if (!records.has(name)) records.set(name, {
      value: typeof initial === "function" ? (initial as () => T)() : initial,
      listeners: new Set(),
    });
    return records.get(name)!;
  }, [scope, name]);
  const subscribe = useCallback((listener: () => void) => {
    record.listeners.add(listener);
    return () => { record.listeners.delete(listener); };
  }, [record]);
  const snapshot = useCallback(() => record.value as T, [record]);
  const setValue = useCallback((next: SetStateAction<T>) => {
    const value = typeof next === "function" ? (next as (old: T) => T)(record.value as T) : next;
    if (Object.is(record.value, value)) return;
    record.value = value;
    record.listeners.forEach((listener) => listener());
  }, [record]);

  return [useSyncExternalStore(subscribe, snapshot, snapshot), setValue] as const;
}
