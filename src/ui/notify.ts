import { useAppStore, type NotificationPrefs } from '../store/useAppStore';

/**
 * Chrome notifications, decoupled from recommendations: per-type toggles
 * + master switch only decide whether a notification is shown; they
 * never gate ranking or Builder. Deduped per key for 5 minutes; every
 * shown notification is logged. No data leaves the browser.
 */
const lastSent = new Map<string, number>();

export type NotificationType = keyof NotificationPrefs;

export function notificationTypeForKey(key: string): NotificationType {
  if (key.startsWith('stale-')) return 'staleFeed';
  if (key.startsWith('wall-break')) return 'wallBreak';
  if (key.startsWith('iv-spike')) return 'ivSpike';
  if (key.startsWith('scanner')) return 'scanner';
  return 'opportunity';
}

export function notifyOnce(
  key: string,
  title: string,
  message: string,
  enabled: boolean,
  nowMs = Date.now(),
  type: NotificationType = notificationTypeForKey(key),
): boolean {
  if (!enabled) return false;
  const prefs = useAppStore.getState().settings.profit;
  if (!prefs.alertsEnabled || !prefs.notifications[type]) return false;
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
    useAppStore.getState().addNotificationLog({ type, title, message });
    return true;
  } catch {
    return false;
  }
}
