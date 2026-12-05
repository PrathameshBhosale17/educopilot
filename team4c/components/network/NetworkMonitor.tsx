"use client";

import { useEffect, useRef } from "react";

import { startNetworkMonitor, subscribeNetworkEvents } from "@/lib/networkMonitor";
import { BACK_ONLINE_NOTICE, getQualityTransitionNotice, type NetworkNotice } from "@/lib/networkQuality";
import { toast } from "@/store/useToastStore";

/** The same notice is never repeated within this window (e.g. a flapping
 * Wi-Fi connection toggling offline/online every few seconds). */
const DUPLICATE_NOTICE_WINDOW_MS = 15_000;

/**
 * Starts the single network monitor for the authenticated app and turns
 * its committed state transitions into toasts via the existing toast
 * system (store/useToastStore.ts). Renders nothing.
 *
 * Mounted once in app/(dashboard)/layout.tsx, so monitoring only runs on
 * signed-in pages (dashboard + workspace), not on the public landing page.
 */
export function NetworkMonitor() {
  const lastShownRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    function show(notice: NetworkNotice) {
      const now = Date.now();
      const lastShown = lastShownRef.current.get(notice.title);
      if (lastShown !== undefined && now - lastShown < DUPLICATE_NOTICE_WINDOW_MS) {
        return;
      }
      lastShownRef.current.set(notice.title, now);
      toast(notice);
    }

    // Subscribe BEFORE starting so a page loaded while offline still
    // announces it.
    const unsubscribe = subscribeNetworkEvents((event) => {
      if (event.type === "online") {
        show(BACK_ONLINE_NOTICE);
        return;
      }
      const notice = getQualityTransitionNotice(event.from, event.to, {
        afterReconnect: event.afterReconnect,
        veryPoorReason: event.veryPoorReason,
      });
      if (notice) {
        show(notice);
      }
    });
    const stop = startNetworkMonitor();

    return () => {
      stop();
      unsubscribe();
    };
  }, []);

  return null;
}
