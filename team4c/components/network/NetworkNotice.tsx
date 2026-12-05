"use client";

import { useNetworkQuality } from "@/hooks/useNetworkQuality";
import type { NetworkQuality } from "@/lib/networkQuality";
import { cn } from "@/lib/utils";
import { NETWORK_VISUALS } from "@/components/network/networkVisuals";

/**
 * Small, inline, NON-BLOCKING hints shown next to network-dependent
 * actions. They never disable anything — sending and uploading always
 * remain possible; these only set expectations.
 *
 * Each renders a persistent `aria-live="polite"` region (empty when the
 * connection is fine), so a change is announced to screen readers without
 * the region itself mounting/unmounting.
 */

function chatMessage(quality: NetworkQuality, isStreaming: boolean): string | null {
  switch (quality) {
    case "offline":
      return "You're offline — your message will be queued.";
    case "poor":
      return isStreaming
        ? "Connection is unstable. The response may take longer."
        : "Slow connection — your response may take longer.";
    case "very-poor":
      return isStreaming
        ? "Connection is unstable. The response may take significantly longer."
        : "Very slow connection — your response may take significantly longer.";
    default:
      return null;
  }
}

function uploadMessage(quality: NetworkQuality): string | null {
  switch (quality) {
    case "offline":
      return "You're offline — uploads can't start until your connection is restored.";
    case "poor":
      return "Slow connection — upload may take longer.";
    case "very-poor":
      return "Very slow connection — this upload may take significantly longer.";
    default:
      return null;
  }
}

function NoticeLine({ quality, message, className }: { quality: NetworkQuality; message: string | null; className?: string }) {
  const visual = NETWORK_VISUALS[quality];
  const Icon = visual.icon;
  return (
    <div aria-live="polite" className={cn(message ? className : undefined)}>
      {message ? (
        <p className={cn("flex items-center gap-1.5 text-xs", visual.textClass)} data-testid="network-notice">
          <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {message}
        </p>
      ) : null}
    </div>
  );
}

/** Shown directly above the AI Tutor input (components/chat/ChatPanel.tsx). */
export function ChatNetworkNotice({ isStreaming }: { isStreaming: boolean }) {
  const { quality } = useNetworkQuality();
  return <NoticeLine quality={quality} message={chatMessage(quality, isStreaming)} className="px-3 pb-2 pt-1" />;
}

/** Shown in the Add Material dialog and above in-progress uploads
 * (components/shared/workspace-files.tsx). */
export function UploadNetworkNotice({ className }: { className?: string }) {
  const { quality } = useNetworkQuality();
  return <NoticeLine quality={quality} message={uploadMessage(quality)} className={className} />;
}
