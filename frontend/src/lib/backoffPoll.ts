export function createBackoffPoll(task: () => Promise<void>, normalMs = 60000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | null = null;
  let stopped = false;
  let failures = 0;
  let nextAt = 0;

  function refresh(force = false): Promise<void> {
    if (stopped) return Promise.resolve();
    if (pending) return pending;
    if ((!force || failures > 0) && Date.now() < nextAt) return Promise.resolve();
    clearTimeout(timer);
    pending = Promise.resolve().then(() => { if (!stopped) return task(); }).then(() => { failures = 0; }, () => { failures++; }).finally(() => {
      pending = null;
      const delay = failures ? Math.min(30000, 1000 * 2 ** Math.min(failures - 1, 5)) : normalMs;
      nextAt = Date.now() + delay;
      if (!stopped) timer = setTimeout(() => void refresh(), delay);
    });
    return pending;
  }

  return { refresh, stop: () => { stopped = true; clearTimeout(timer); } };
}
