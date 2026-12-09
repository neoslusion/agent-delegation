import { watch } from 'node:fs';

// Wait until any watched directory reports a filesystem change, or until the
// timeout / fallback interval elapses. Watchers use persistent: false and are
// always closed before resolving so no handles leak across calls.
export function waitForChange(dirs, { timeoutMs = Infinity, fallbackMs = 500 } = {}) {
  const waitMs = Math.max(0, Math.min(timeoutMs, fallbackMs));
  if (waitMs === 0) return Promise.resolve(false);
  return new Promise(resolve => {
    const watchers = [];
    let settled = false;
    let timer;
    const finish = changed => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const watcher of watchers) {
        try { watcher.close(); } catch {}
      }
      resolve(changed);
    };
    const unique = [...new Set((dirs ?? []).filter(Boolean))];
    for (const dir of unique) {
      try {
        const watcher = watch(dir, { persistent: false }, () => finish(true));
        watcher.on('error', () => {
          try { watcher.close(); } catch {}
        });
        watchers.push(watcher);
      } catch {
        // Directory may not exist yet or platform may reject watch; fallback timer covers it.
      }
    }
    timer = setTimeout(() => finish(false), waitMs);
  });
}

// Watch a directory and invoke onChange immediately on filesystem events, with a
// low-frequency safety fallback timer so missed OS notifications still converge.
export function watchDirectory(dir, onChange, { fallbackMs = 500 } = {}) {
  let closed = false;
  let watcher = null;
  let scheduled = false;
  const trigger = () => {
    if (closed || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!closed) onChange();
    });
  };
  try {
    watcher = watch(dir, { persistent: false }, trigger);
    watcher.on('error', () => {
      try { watcher?.close(); } catch {}
      watcher = null;
    });
  } catch {
    watcher = null;
  }
  const timer = setInterval(() => {
    if (!closed) onChange();
  }, fallbackMs);
  timer.unref();
  return () => {
    closed = true;
    clearInterval(timer);
    try { watcher?.close(); } catch {}
  };
}
