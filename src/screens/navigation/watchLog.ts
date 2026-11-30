export type WatchLogEntry = {
  at: number;
  text: string;
};

const MAX_ENTRIES = 200;
let entries: WatchLogEntry[] = [];
const listeners = new Set<(lines: WatchLogEntry[]) => void>();

function emit(): void {
  for (const listener of [...listeners]) {
    try {
      listener(entries);
    } catch {
      // A broken listener must not stop the watch bridge.
    }
  }
}

export function pushWatchLog(text: string): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  const now = Date.now();
  const last = entries[entries.length - 1];
  if (last && last.text === trimmed && now - last.at < 200) return;
  entries = [...entries.slice(-(MAX_ENTRIES - 1)), {at: now, text: trimmed}];
  emit();
}

export function getWatchLogs(): WatchLogEntry[] {
  return entries;
}

export function clearWatchLogs(): void {
  entries = [];
  emit();
}

export function subscribeWatchLogs(listener: (lines: WatchLogEntry[]) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function watchLogsText(lines: WatchLogEntry[]): string {
  return lines
    .map((line) => `${new Date(line.at).toISOString()} ${line.text}`)
    .join("\n");
}
