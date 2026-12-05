"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CloudOff, Wifi } from "lucide-react";

/** How long the app must sit in the background before coming back refreshes what is on screen. */
const STALE_AFTER_BACKGROUND_MS = 2 * 60_000;

/**
 * Network and app-lifecycle handling for phones (and every other screen).
 *
 * - Offline: a banner says changes cannot be saved; React Query already pauses requests while the
 *   browser reports no connection and retries them when it returns, so nothing is lost or doubled.
 * - Back online: a short confirmation, then the banner goes away.
 * - Back from the background (switching apps on Android) after a couple of minutes: active queries
 *   refetch, so a phone left on the Pipeline does not show yesterday's board. Window focus refetch
 *   stays off globally, so desktop tab switching does not trigger requests.
 */
export function Connectivity() {
  const client = useQueryClient();
  const [online, setOnline] = React.useState(true);
  const [justReconnected, setJustReconnected] = React.useState(false);

  React.useEffect(() => {
    setOnline(navigator.onLine);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const goOffline = () => {
      clearTimeout(timer);
      setJustReconnected(false);
      setOnline(false);
    };
    const goOnline = () => {
      setOnline(true);
      setJustReconnected(true);
      clearTimeout(timer);
      timer = setTimeout(() => setJustReconnected(false), 3000);
    };
    let hiddenAt: number | null = null;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
      } else if (hiddenAt !== null) {
        if (Date.now() - hiddenAt >= STALE_AFTER_BACKGROUND_MS && navigator.onLine) {
          void client.invalidateQueries({ type: "active" });
        }
        hiddenAt = null;
      }
    };
    window.addEventListener("offline", goOffline);
    window.addEventListener("online", goOnline);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("offline", goOffline);
      window.removeEventListener("online", goOnline);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [client]);

  const show = !online || justReconnected;
  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 bottom-[calc(4.75rem+env(safe-area-inset-bottom))] z-[60] flex justify-center px-4 lg:bottom-4 md:[@media(max-height:30rem)]:bottom-4"
    >
      {show ? (
        <p className="flex items-center gap-2 rounded-full bg-fg px-4 py-2 text-sm font-medium text-bg shadow-lg">
          {online ? <Wifi className="size-4" aria-hidden /> : <CloudOff className="size-4" aria-hidden />}
          {online ? "Back online" : "You're offline. Changes can't be saved until you reconnect."}
        </p>
      ) : null}
    </div>
  );
}
