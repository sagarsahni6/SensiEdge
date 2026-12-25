/**
 * Chrome notifications from extension pages (exit/alert rules).
 * Deduped per key for 5 minutes; respects alertsEnabled/alertsPaused.
 * No data leaves the browser.
 */
const lastSent = new Map<string, number>();

export function notifyOnce(
  key: string,
  title: string,
  message: string,
  enabled: boolean,
  nowMs = Date.now(),
): boolean {
  if (!enabled) return false;
  const prev = lastSent.get(key) ?? 0;
  if (nowMs - prev < 5 * 60_000) return false;
  try {
    if (typeof chrome === 'undefined' || !chrome.notifications?.create) return false;
    chrome.notifications.create(`sensiedge-${key}-${nowMs}`, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title,
      message,
    });
    lastSent.set(key, nowMs);
    return true;
  } catch {
    return false;
  }
}
