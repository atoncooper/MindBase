/**
 * Browser notifications for background chat turns.
 *
 * The in-app toast covers "user returns to the tab"; this module covers the
 * case where the tab is still open but hidden and the turn finishes. Permission
 * is requested lazily on the first send (a user gesture, otherwise browsers
 * reject requestPermission). Optional: no-op when the API is unavailable or
 * the user denied it.
 */
const PROMPTED_KEY = "mindbase.notify.browser.prompted";

export function browserNotificationsSupported(): boolean {
  return typeof window !== "undefined" && "Notification" in window;
}

function prompted(): boolean {
  try {
    return localStorage.getItem(PROMPTED_KEY) === "1";
  } catch {
    return true;
  }
}

function markPrompted(): void {
  try {
    localStorage.setItem(PROMPTED_KEY, "1");
  } catch {
    // storage unavailable: don't retry every send
  }
}

/** Ask once (on a user gesture); returns whether notifications are usable now. */
export async function maybeEnableBrowserNotifications(): Promise<boolean> {
  if (!browserNotificationsSupported()) return false;
  if (Notification.permission === "granted") return true;
  if (Notification.permission === "denied" || prompted()) return false;
  markPrompted();
  try {
    return (await Notification.requestPermission()) === "granted";
  } catch {
    return false;
  }
}

export function isPageHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

/** Notify a finished turn; clicking focuses the tab and opens the session. */
export function notifyTurnComplete(params: {
  title: string;
  body: string;
  sessionId?: string;
  turnId?: string;
}): void {
  if (!browserNotificationsSupported() || Notification.permission !== "granted") return;
  try {
    const notification = new Notification(params.title, {
      body: params.body.slice(0, 160),
      tag: params.turnId ? "mindbase-turn-" + params.turnId : "mindbase-turn",
      silent: false,
    });
    notification.onclick = () => {
      try {
        window.focus();
        if (params.sessionId) {
          window.location.assign("/chat?session=" + encodeURIComponent(params.sessionId));
        }
      } finally {
        notification.close();
      }
    };
  } catch {
    // Some browsers throw when the page is not fully active; ignore.
  }
}
