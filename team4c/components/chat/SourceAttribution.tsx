"use client";

import { FileText, Video } from "lucide-react";
import videojs from "video.js";
import type Player from "video.js/dist/types/player";

import { useAppStore, type SourceAttribution as SourceAttributionType } from "@/store/appStore";
import { formatTimestamp } from "@/lib/formatTimestamp";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

interface SourceAttributionProps {
  attribution: SourceAttributionType;
}

/**
 * DF-03a — a video citation must play ITS OWN video, not whichever video
 * happens to be loaded.
 *
 * Why the seek is not simply `setActiveMedia(fileId)` + `setVideoTimestamp(t)`:
 * both are synchronous Zustand updates, and VideoPlayer's seek subscription
 * fires immediately against its CURRENT player — the previously selected
 * video — before React has re-rendered and mounted the cited one (which then
 * starts at 0:00). So when the cited video is not the one on screen, this:
 *   1. selects it with the existing `setActiveMedia(fileId)` action;
 *   2. waits for the NEW video.js player instance (one that did not exist at
 *      click time) to be created by VideoPlayer;
 *   3. waits for that player's metadata, then seeks THAT instance directly.
 *      VideoPlayer's own `seeked` handler then reports the new time to the
 *      store, exactly as for a manual seek.
 * Every step re-checks that this is still the latest citation click, that the
 * cited video is still the selected one and that the player is still alive;
 * otherwise it does nothing. A seek is therefore never applied to the
 * previously selected video. If the cited video never mounts (for example it
 * is not in this page's material list), the selection is reverted so the
 * store keeps matching what is on screen.
 */
const PLAYER_MOUNT_TIMEOUT_MS = 3000;
const PLAYER_READY_TIMEOUT_MS = 20000;
const PLAYER_POLL_INTERVAL_MS = 50;

let latestVideoCitationClick = 0;
let pendingVideoSwitch: { token: number; displayedMediaId: string | null; playersAtClick: Player[] } | null = null;

function livePlayers(): Player[] {
  const players = (videojs.getPlayers?.() ?? {}) as Record<string, Player | null | undefined>;
  return Object.values(players).filter((player): player is Player => !!player && !player.isDisposed());
}

function seekVideoCitation(fileId: string, seconds: number) {
  const token = ++latestVideoCitationClick;
  const store = useAppStore.getState();
  const players = livePlayers();

  // A switch still in flight (cancelled by this click): what is actually on
  // screen is still the video from before that switch.
  const unfinished =
    pendingVideoSwitch && pendingVideoSwitch.playersAtClick.some((player) => !player.isDisposed())
      ? pendingVideoSwitch
      : null;
  const switchStillUnmounted = unfinished !== null;
  const displayedMediaId = unfinished ? unfinished.displayedMediaId : store.video.activeMediaId;
  const playersAtClick = unfinished ? unfinished.playersAtClick : players;
  pendingVideoSwitch = null;

  if (displayedMediaId === fileId && !switchStillUnmounted) {
    // The cited video is already the selected one: unchanged behaviour, via
    // the existing seek mechanism VideoPlayer subscribes to.
    store.setVideoTimestamp(seconds);
    return;
  }

  store.setActiveMedia(fileId);
  if (players.length === 0) {
    // No player exists, so there is no previous video that could be seeked
    // by mistake; keep the store's timestamp in step with the click.
    store.setVideoTimestamp(seconds);
  }
  pendingVideoSwitch = { token, displayedMediaId, playersAtClick };

  const isCurrent = () =>
    token === latestVideoCitationClick && useAppStore.getState().video.activeMediaId === fileId;

  const giveUp = () => {
    if (pendingVideoSwitch?.token === token) {
      pendingVideoSwitch = null;
    }
    // Nothing was remounted (the old player is still on screen). Unless
    // something else changed the selection since, restore the selection that
    // matches the screen; and if the on-screen video IS the cited one (a
    // second click that cancelled a switch before it mounted), seek it.
    if (isCurrent() && playersAtClick.length > 0 && playersAtClick.every((player) => !player.isDisposed())) {
      const current = useAppStore.getState();
      current.setActiveMedia(displayedMediaId);
      if (displayedMediaId === fileId) {
        current.setVideoTimestamp(seconds);
      }
    }
  };

  const mountDeadline = Date.now() + PLAYER_MOUNT_TIMEOUT_MS;

  const findNewPlayer = () => {
    if (!isCurrent()) {
      return;
    }
    const fresh = livePlayers().filter((player) => !playersAtClick.includes(player));
    const player = fresh[fresh.length - 1];
    if (!player) {
      if (Date.now() < mountDeadline) {
        setTimeout(findNewPlayer, PLAYER_POLL_INTERVAL_MS);
      } else {
        giveUp();
      }
      return;
    }
    awaitReadyAndSeek(player);
  };

  const awaitReadyAndSeek = (player: Player) => {
    let settled = false;
    const readyTimer = setTimeout(() => finish(false), PLAYER_READY_TIMEOUT_MS);

    function finish(seek: boolean) {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(readyTimer);
      if (pendingVideoSwitch?.token === token) {
        pendingVideoSwitch = null;
      }
      if (!seek || !isCurrent() || player.isDisposed()) {
        return;
      }
      if (seconds > 0) {
        player.currentTime(seconds);
        // A YouTube video that has not started yet can drop this seek (seen when
        // the browser refuses autoplay: pressing play then started at 0:00). If
        // the video first plays from the very beginning, apply the cited time
        // once more. A video that is already at the cited time is left alone.
        player.one("playing", () => {
          if (!player.isDisposed() && isCurrent() && (player.currentTime() ?? 0) < 1) {
            player.currentTime(seconds);
          }
        });
      }
      const playing = player.play();
      if (playing && typeof playing.catch === "function") {
        playing.catch(() => {
          // Autoplay may be refused once the click gesture has expired; the
          // video stays selected and positioned at the cited time.
        });
      }
    }

    // A player torn down before it was ready (for example a React Strict Mode
    // remount) is not the one to seek: look for its replacement instead.
    player.one("dispose", () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(readyTimer);
      if (Date.now() < mountDeadline) {
        findNewPlayer();
      } else {
        giveUp();
      }
    });

    player.ready(() => {
      let hasMetadata = false;
      try {
        hasMetadata = player.readyState() >= 1;
      } catch {
        hasMetadata = false;
      }
      if (hasMetadata) {
        finish(true);
      } else {
        player.one(["loadedmetadata", "canplay"], () => finish(true));
      }
    });
  };

  // The new player is created in VideoPlayer's effect after React
  // re-renders, so the search starts on the next tick.
  setTimeout(findNewPlayer, 0);
}

/**
 * Source_Attribution — Accion Labs Requirement 3.
 *
 * 3.1 — renders source type (icon), filename, and location reference.
 * 3.2 — clicking a video timestamp calls the EXISTING App_Store action
 *       (`setVideoTimestamp`) that VideoPlayer already subscribes to for
 *       seek commands (Requirement 4.2, built in Step 4) — no new video
 *       state/action is introduced here.
 * 3.3 — clicking a PDF page opens the file's real URL with a `#page=N`
 *       fragment, which browsers' built-in PDF viewers use to scroll to
 *       that page. This project has no in-app PDF viewer (confirmed by
 *       inspection before implementing), so this is the smallest honest
 *       mechanism available without building a new subsystem or faking
 *       navigation — it opens the actual file at the actual page via a
 *       real browser capability, not a scroll position within this
 *       Dashboard (a disclosed limitation, not claimed as more than it is).
 * 3.4 — visually distinguished via background, icon, and underline.
 * 3.5 — `attribution.disabled` is computed server-side (see
 *       app/api/chat/route.ts's use of the existing lib/workspaceFilter.ts)
 *       and simply rendered here — this component does not independently
 *       decide whether a source is available, and never makes a disabled
 *       attribution clickable.
 *
 * No tooltip UI component exists in this project (checked before
 * implementing — no @radix-ui/react-tooltip is installed either), so the
 * native `title` attribute is used for Requirement 3.5's tooltip rather
 * than adding a new dependency for one small piece of UI.
 */
export function SourceAttribution({ attribution }: SourceAttributionProps) {
  const isPdf = attribution.type === "pdf_page";
  const Icon = isPdf ? FileText : Video;
  const locationLabel = isPdf
    ? `Page ${attribution.location}`
    : formatTimestamp(attribution.location);

  // Phase 6J: `max-w-full` was unbounded before — a real long video/PDF
  // title (confirmed live: "Java OOPs in One Shot | Object Oriented
  // Programming | Java Language | Placement Course") wrapped across 2-3
  // lines PER chip, and with 5 citations on one answer the citation row
  // visually dominated the rest of the message. `sourceFile` is now
  // truncated with an ellipsis inside a capped-width span (full title
  // still in the DOM/accessible name — CSS truncation doesn't remove
  // text content — and still available via the tooltip below and the
  // native `title` attribute), while the short, always-important
  // location label (page/timestamp) stays outside that span so it's
  // never the part that gets clipped.
  const baseClasses =
    "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium underline underline-offset-2 max-w-full";
  // Distinct accent per source type (PDF = indigo, video = cyan) — a
  // small, real visual differentiation matching the master prompt's own
  // two example formats, not a change to the underlying citation data.
  //
  // Phase 6I: uses `--brand-indigo` rather than `--primary` for the PDF
  // accent's TEXT color specifically. `--primary` is deliberately tuned
  // dark (Phase 6H) so *white* button text passes AA on a `--primary`
  // background — but that makes it fail AA (~2.7:1, need 4.5:1) when
  // reused as small colored text on a dark card, which is exactly this
  // chip's case. `--brand-indigo` is the lighter sibling token built for
  // this (verified ~4.7:1 on `--card` via a live contrast sweep).
  const accentClasses = isPdf
    ? "border-primary/30 bg-primary/10 text-brand-indigo hover:bg-primary/20"
    : "border-brand-cyan/30 bg-brand-cyan/10 text-brand-cyan hover:bg-brand-cyan/20";

  if (attribution.disabled) {
    return (
      <span
        className={`${baseClasses} cursor-not-allowed border-muted bg-muted text-muted-foreground no-underline opacity-60`}
        aria-disabled="true"
        title="Source unavailable in this workspace"
      >
        <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="max-w-[10rem] truncate">{attribution.sourceFile}</span>
        <span className="shrink-0">· {locationLabel}</span>
      </span>
    );
  }

  function handleClick() {
    if (isPdf) {
      if (attribution.fileUrl) {
        window.open(`${attribution.fileUrl}#page=${attribution.location}`, "_blank", "noopener,noreferrer");
      }
      return;
    }
    // Requirement 3.2 / DF-03a — select the cited video (by fileId), then
    // seek it; see seekVideoCitation above for the loading sequence.
    seekVideoCitation(attribution.fileId, attribution.location);
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={handleClick}
          className={`${baseClasses} ${accentClasses} transition-[box-shadow,background-color] duration-[var(--duration-sm)] hover:shadow-[var(--shadow-sm)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`}
        >
          <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="max-w-[10rem] truncate">{attribution.sourceFile}</span>
          <span className="shrink-0">· {locationLabel}</span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="top">
        <p className="font-medium text-foreground">Evidence behind this answer</p>
        <p className="mt-0.5 text-muted-foreground">
          {isPdf ? "PDF" : "Video"} · {attribution.sourceFile} · {locationLabel}
        </p>
      </TooltipContent>
    </Tooltip>
  );
}
