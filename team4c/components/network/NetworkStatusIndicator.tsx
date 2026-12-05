"use client";

import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2, RefreshCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useNetworkQuality } from "@/hooks/useNetworkQuality";
import { QUALITY_LABEL, QUALITY_TOOLTIP, describeVeryPoor, type NetworkQuality } from "@/lib/networkQuality";
import { cn } from "@/lib/utils";
import { NETWORK_VISUALS, formatLatency, formatMbps, formatRelativeTime } from "@/components/network/networkVisuals";

const PANEL_WIDTH = 288;
const VIEWPORT_MARGIN = 8;

interface PanelPosition {
  top: number;
  left: number;
  width: number;
}

function computePosition(trigger: HTMLElement): PanelPosition {
  const rect = trigger.getBoundingClientRect();
  const width = Math.min(PANEL_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2);
  const left = Math.min(
    Math.max(rect.right - width, VIEWPORT_MARGIN),
    window.innerWidth - width - VIEWPORT_MARGIN
  );
  return { top: rect.bottom + 8, left, width };
}

function qualityMessage(quality: NetworkQuality, veryPoorReason: Parameters<typeof describeVeryPoor>[0]): string | null {
  switch (quality) {
    case "moderate":
      return "Your connection is slower than usual. Some AI responses or uploads may take longer.";
    case "poor":
      return "AI responses and uploads may take longer.";
    case "very-poor":
      return describeVeryPoor(veryPoorReason);
    case "offline":
      return "You're currently offline. Messages will be queued and sent when your connection is restored.";
    case "unknown":
      return "Connection quality unavailable. The app will keep working normally.";
    default:
      return null;
  }
}

/**
 * Compact network-status pill for the AI Tutor header. Icon + label on
 * `sm:` and up, icon-only below (full label always in aria-label and the
 * tooltip). Clicking opens a small, non-modal details popover with a
 * "Check connection" action.
 *
 * The popover is portaled to <body> with fixed positioning because the
 * chat Card is `overflow-hidden` (it bounds ChatPanel's scroll region) and
 * would otherwise clip it. It is a disclosure-style dialog: Escape and
 * outside click close it, focus moves into it on open and back to the
 * trigger on Escape, and tabbing out of it closes it.
 *
 * Integration change (UI fix): when `panelHost` is given (the AI Tutor card
 * passes an empty slot directly under its header), the details panel opens
 * INLINE in that slot instead of floating: it pushes the chat down rather
 * than covering the source picker, empty-state text, messages or input, it
 * is never clipped by the card's `overflow-hidden`, and its position cannot
 * go stale when the layout shifts without a resize/scroll (the floating
 * panel's coordinates are only computed on open, resize and scroll). Both
 * modes now use the opaque popover surface (`bg-popover`) - the original
 * `glass-panel` is a ~55%-alpha blurred background, so text behind it
 * showed through. Without `panelHost` the original floating behaviour is
 * kept, additionally limited to the viewport height.
 *
 * Fix 2: in inline mode an outside CLICK (not pointerdown) closes the
 * panel. Closing collapses the inline panel and shifts the content below
 * it upwards; closing on pointerdown made that shift happen between press
 * and release, so the click on the control below (e.g. the conversation
 * history toggle) landed elsewhere and was lost. `labelVisibility=
 * "container"` shows the text label from the width of the nearest
 * `@container` (the AI Tutor card header) instead of the viewport: at
 * tablet width that card is ~200 px wide and the full-label pill was
 * clipped. Below the threshold the pill is icon-only, as on phones; the
 * label stays in aria-label and the tooltip.
 */
export function NetworkStatusIndicator({
  className,
  panelHost,
  labelVisibility = "viewport",
}: {
  className?: string;
  panelHost?: HTMLElement | null;
  labelVisibility?: "viewport" | "container";
}) {
  const network = useNetworkQuality();
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<PanelPosition | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // Fix 3: true between a pointer press and its click while the panel is open.
  const pointerPressRef = useRef(false);
  const panelId = useId();
  const headingId = useId();

  const inline = Boolean(panelHost);
  const { quality } = network;
  const visual = NETWORK_VISUALS[quality];
  const Icon = visual.icon;
  const label = QUALITY_LABEL[quality];

  function toggle() {
    if (open) {
      setOpen(false);
      return;
    }
    if (!inline && triggerRef.current) {
      setPosition(computePosition(triggerRef.current));
    }
    setNow(Date.now());
    setOpen(true);
  }

  useEffect(() => {
    if (!open) return;

    const frame = requestAnimationFrame(() => panelRef.current?.focus());

    function reposition() {
      if (!inline && triggerRef.current) setPosition(computePosition(triggerRef.current));
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    }
    function onPointerPress() {
      pointerPressRef.current = true;
    }
    function onPointerCancel() {
      pointerPressRef.current = false;
    }
    function onOutsideInteraction(event: Event) {
      pointerPressRef.current = false;
      const target = event.target as Node | null;
      if (target && !panelRef.current?.contains(target) && !triggerRef.current?.contains(target)) {
        setOpen(false);
      }
    }
    const clock = setInterval(() => setNow(Date.now()), 5_000);

    if (!inline) {
      window.addEventListener("resize", reposition);
      window.addEventListener("scroll", reposition, true);
    }
    // Inline: close after the click has reached its own target (see Fix 2).
    const outsideEvent = inline ? "click" : "pointerdown";
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener(outsideEvent, onOutsideInteraction);
    if (inline) {
      // Fix 3: a press on a focusable control outside moves focus on
      // mousedown; the blur below must not collapse the panel (and shift the
      // layout) before that control receives its click.
      document.addEventListener("pointerdown", onPointerPress, true);
      document.addEventListener("pointercancel", onPointerCancel, true);
    }
    return () => {
      pointerPressRef.current = false;
      document.removeEventListener("pointerdown", onPointerPress, true);
      document.removeEventListener("pointercancel", onPointerCancel, true);
      cancelAnimationFrame(frame);
      clearInterval(clock);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener(outsideEvent, onOutsideInteraction);
    };
  }, [open, inline]);

  const bandwidthLabel = network.downlinkSource === "measured" ? "Measured speed" : "Estimated speed";
  const message = qualityMessage(quality, network.veryPoorReason);
  const isOffline = quality === "offline";

  const panel =
    open && (inline || position) ? (
      <div
        ref={panelRef}
        id={panelId}
        role="dialog"
        aria-modal="false"
        aria-labelledby={headingId}
        tabIndex={-1}
        onBlur={(event) => {
          // Fix 3: inline + pointer press → the document click handler closes it.
          if (inline && pointerPressRef.current) return;
          const next = event.relatedTarget as Node | null;
          if (next && !panelRef.current?.contains(next) && !triggerRef.current?.contains(next)) {
            setOpen(false);
          }
        }}
        style={
          inline || !position
            ? undefined
            : {
                top: position.top,
                left: position.left,
                width: position.width,
                maxHeight: Math.max(160, window.innerHeight - position.top - VIEWPORT_MARGIN),
              }
        }
        className={cn(
          "animate-fade-up-in bg-popover text-sm text-popover-foreground focus-visible:outline-none",
          inline
            ? "border-b border-border/60 px-4 py-3"
            : "fixed z-50 overflow-y-auto rounded-lg border border-border p-4 shadow-[var(--shadow-lg)]"
        )}
      >
        <div className={inline ? "max-w-sm" : undefined}>
        <p id={headingId} className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          Network status
        </p>
        <p className={cn("mt-2 flex items-center gap-2 font-medium", visual.textClass)}>
          <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
          {label}
        </p>

        {!isOffline ? (
          <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs">
            {network.downlink !== null ? (
              <>
                <dt className="text-muted-foreground">{bandwidthLabel}</dt>
                <dd className="text-right font-medium text-foreground">{formatMbps(network.downlink)}</dd>
              </>
            ) : null}
            {network.latency !== null ? (
              <>
                <dt className="text-muted-foreground">Latency</dt>
                <dd className="text-right font-medium text-foreground">
                  {formatLatency(network.latency, network.latencyTimedOut)}
                </dd>
              </>
            ) : null}
            {network.lastChecked !== null ? (
              <>
                <dt className="text-muted-foreground">Last checked</dt>
                <dd className="text-right font-medium text-foreground">{formatRelativeTime(network.lastChecked, now)}</dd>
              </>
            ) : null}
          </dl>
        ) : null}

        {message ? <p className="mt-3 text-xs leading-relaxed text-muted-foreground">{message}</p> : null}

        {network.downlinkSource === "estimated" && !isOffline ? (
          <p className="mt-2 text-[0.7rem] leading-relaxed text-muted-foreground/80">
            Estimated speed is your browser&apos;s estimate, not a measured speed.
          </p>
        ) : null}

        {!isOffline ? (
          <div className="mt-3">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="w-full"
              onClick={() => void network.recheck()}
              disabled={network.isChecking}
            >
              {network.isChecking ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {network.isChecking ? "Checking connection…" : "Check connection"}
            </Button>
          </div>
        ) : null}

        <p className="sr-only" aria-live="polite">
          {network.isChecking ? "Checking connection…" : `Network status: ${label}`}
        </p>
        </div>
      </div>
    ) : null;

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            ref={triggerRef}
            type="button"
            onClick={toggle}
            aria-label={`Network status: ${label}`}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={open ? panelId : undefined}
            className={cn(
              "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-border/70 bg-card/60 px-2 text-xs font-medium text-foreground/90 transition-colors duration-[var(--duration-sm)] hover:border-primary/40 hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              className
            )}
          >
            <span className="relative flex h-3.5 w-3.5 items-center justify-center">
              <Icon className={cn("h-3.5 w-3.5", visual.textClass)} aria-hidden="true" />
              {network.isChecking ? (
                <span
                  className={cn("absolute -right-0.5 -top-0.5 h-1.5 w-1.5 animate-pulse rounded-full", visual.dotClass)}
                  aria-hidden="true"
                />
              ) : null}
            </span>
            <span
              className={cn(
                "hidden whitespace-nowrap",
                labelVisibility === "container" ? "@sm:inline" : "sm:inline"
              )}
            >
              {label}
            </span>
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <p>{QUALITY_TOOLTIP[quality]}</p>
        </TooltipContent>
      </Tooltip>
      {panel ? createPortal(panel, panelHost ?? document.body) : null}
    </>
  );
}
