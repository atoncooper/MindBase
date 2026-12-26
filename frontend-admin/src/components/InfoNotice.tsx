import { useState } from "react";
import { Alert } from "antd";
import type { AlertProps } from "antd";

const STORAGE_PREFIX = "mb-admin-info-dismissed:";

/**
 * 蓝色 information alert with a close button. When persistKey is supplied the
 * dismissal is remembered per browser so cosmetic help text stays out of the
 * way after it has been read. Error / warning alerts stay untouched.
 */
export default function InfoNotice({
  persistKey,
  onClose,
  ...rest
}: AlertProps & { persistKey?: string }) {
  const storageKey = persistKey ? STORAGE_PREFIX + persistKey : null;
  const [dismissed, setDismissed] = useState<boolean>(() => {
    if (!storageKey) return false;
    try {
      return window.localStorage.getItem(storageKey) === "1";
    } catch {
      return false;
    }
  });

  if (dismissed) return null;

  return (
    <Alert
      {...rest}
      type="info"
      showIcon
      closable
      onClose={(event) => {
        setDismissed(true);
        try {
          if (storageKey) window.localStorage.setItem(storageKey, "1");
        } catch {
          // localStorage may be unavailable (private mode / policy); closing
          // still works for the current page view via component state.
        }
        onClose?.(event);
      }}
    />
  );
}
