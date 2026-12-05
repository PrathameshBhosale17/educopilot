import { AppShell } from "@/components/shared/AppShell";
import { NetworkMonitor } from "@/components/network/NetworkMonitor";
import { SessionExpiryWatcher } from "@/components/shared/SessionExpiryWatcher";

/**
 * Layout for the (dashboard) route group.
 * Route protection (redirecting unauthenticated users) is added in Phase 4
 * via middleware.ts, per docs/decisions.md §7. Not implemented yet.
 *
 * Phase 6E: replaced the single top SiteNav with the persistent AppShell
 * (sidebar + workspace switcher on desktop, drawer on mobile) — purely a
 * navigation/visual change, no route protection or auth behavior altered.
 *
 * Network Intelligence (ported from the original Team 4C project):
 * <NetworkMonitor /> (renders nothing) starts the single client-side
 * network monitor for signed-in pages only. Route protection (proxy.ts)
 * is unchanged.
 */
export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  return (
    <AppShell>
      <NetworkMonitor />
      {/* Task 17: expired-session detection and recovery for the protected area only. */}
      <SessionExpiryWatcher />
      {children}
    </AppShell>
  );
}
