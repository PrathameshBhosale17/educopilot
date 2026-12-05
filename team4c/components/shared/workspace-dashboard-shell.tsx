"use client";

import { useEffect, useRef, useState } from "react";
import { Film, Sparkles } from "lucide-react";

import { Card, CardHeader, CardContent, CardTitle } from "@/components/ui/card";
import { WorkspaceFiles, type MaterialSummary } from "@/components/shared/workspace-files";
import { ChatPanel } from "@/components/chat/ChatPanel";
import { ConversationSidebar } from "@/components/shared/ConversationSidebar";
import { VideoPlayer } from "@/components/video/VideoPlayer";
import { TabNavigation } from "@/components/shared/TabNavigation";
import { PanelErrorBoundary } from "@/components/shared/PanelErrorBoundary";
import { EmptyState } from "@/components/shared/EmptyState";
import { NetworkStatusIndicator } from "@/components/network/NetworkStatusIndicator";
import { useWorkspaceInit } from "@/hooks/useWorkspaceInit";
import { useAppStore } from "@/store/appStore";

interface WorkspaceDashboardShellProps {
  workspaceId: string;
  workspaceName: string;
  initialMaterials: MaterialSummary[];
  initialVideoFile: MaterialSummary | undefined;
}

const TABS = [
  { id: "video", label: "Video" },
  { id: "chat", label: "AI Tutor" },
  { id: "files", label: "Materials" },
] as const;

type TabId = (typeof TABS)[number]["id"];

/**
 * Same rule VideoPlayer uses to tell an external seek command from its own
 * timeupdate reports (VideoPlayer.tsx): a jump larger than this is a seek.
 */
const EXTERNAL_SEEK_THRESHOLD_SECONDS = 0.5;

function isPlayableVideo(file: MaterialSummary, id: string | null) {
  return file.id === id && (file.type === "video" || file.type === "youtube_url") && file.status === "ready";
}

/**
 * Accion Labs Requirement 1 (Interactive Learning Dashboard) — the 3-panel
 * shell. Extracted into its own client component specifically because
 * `useWorkspaceInit` (Task 1.3) is a client hook, while the parent page
 * remains a Server Component doing the actual authenticated/ownership-
 * checked data fetch (Phase 4/5 pattern, unchanged) — this wrapper is the
 * smallest boundary needed, not a conversion of the whole page.
 *
 * 1.1 — the three panels render in a responsive layout at `md:` (768px)
 *       and above (confirmed against Tailwind's actual
 *       `--breakpoint-md: 48rem` = 768px). Video and AI Tutor form the
 *       primary two-column learning area (each panel gets roughly half
 *       the row's width, not squeezed into a three-way split); Learning
 *       Materials is a full-width row below, since it's supporting
 *       content rather than a primary, equally-weighted panel.
 * 1.2 — `useWorkspaceInit(workspaceId, initialData)` is called here, with
 *       `initialData` seeded from the server-fetched workspace (the exact
 *       optimization Task 1.3 built `staleTime` for) so this doesn't
 *       trigger a redundant client-side fetch of data the server already
 *       has.
 * 1.3 — below `md:`, only the active tab's panel renders; at `md:` and
 *       above, all three always render regardless of `activeTab`, and the
 *       tab navigation itself is hidden (`md:hidden`). Visibility is
 *       controlled entirely through Tailwind's responsive display
 *       classes (`hidden md:block` / `block md:block`) — the native
 *       `hidden` HTML attribute is deliberately NOT also used here, since
 *       the two would conflict over which one wins at each breakpoint.
 * 1.4 — see components/shared/TabNavigation.tsx for the ARIA tabs pattern
 *       details.
 *
 * Requirement 1.5 (error message + retry on panel failure) is implemented
 * via PanelErrorBoundary wrapping each panel independently — see that
 * component for details. Server-side workspace data-fetch failures are
 * handled separately by the existing app/error.tsx (Next.js's route-level
 * boundary), unchanged.
 */
export function WorkspaceDashboardShell({
  workspaceId,
  workspaceName,
  initialMaterials,
  initialVideoFile,
}: WorkspaceDashboardShellProps) {
  const [activeTab, setActiveTab] = useState<TabId>("video");
  // Network Intelligence UI fix: the slot under the AI Tutor header where the
  // network-status details panel opens inline (see NetworkStatusIndicator).
  const [networkPanelHost, setNetworkPanelHost] = useState<HTMLDivElement | null>(null);

  useWorkspaceInit(workspaceId, { id: workspaceId, name: workspaceName });

  // Requirement fix: clicking a ready video/YouTube item in Learning
  // Materials (components/shared/workspace-files.tsx's handleSelectMaterial)
  // calls the existing setActiveMedia() action; this is what makes that
  // selection actually change what the Video panel displays. The `.find()`
  // against `initialMaterials` — already workspace-scoped, server-verified
  // data passed down from the ownership-checked page fetch — is the
  // security-relevant part: App_Store's `activeMediaId` persists across
  // page loads (Task 1.1), so a stale id left over from a *different*
  // workspace must never be trusted directly. If it doesn't match a file
  // that's genuinely in *this* workspace's own material list, it's simply
  // not found here and safely falls through to the server-computed default
  // — never rendering a foreign file.
  const activeMediaId = useAppStore((state) => state.video.activeMediaId);

  // DF-03b (stale materials): `initialMaterials` is the server snapshot and is
  // only replaced when something calls router.refresh(). A video whose
  // ingestion finishes later (WorkspaceFiles' own background poll keeps only
  // ITS list current) was therefore never selectable here, so selecting it —
  // from a chat citation or the materials list — silently kept showing the old
  // video. When the selected id is not a ready video in the list we have, the
  // list is re-read once from the same ownership-checked endpoint WorkspaceFiles
  // polls. A fresher server snapshot (a new `initialMaterials` prop) always
  // takes precedence over an older client re-read.
  const [refreshedMaterials, setRefreshedMaterials] = useState<{
    basedOn: MaterialSummary[];
    materials: MaterialSummary[];
  } | null>(null);
  const materials =
    refreshedMaterials && refreshedMaterials.basedOn === initialMaterials
      ? refreshedMaterials.materials
      : initialMaterials;
  const refreshAttempts = useRef(new Set<string>());

  const selectedVideoFile = materials.find((file) => isPlayableVideo(file, activeMediaId));
  const defaultVideoFile =
    materials === initialMaterials
      ? initialVideoFile
      : materials.find((file) => isPlayableVideo(file, file.id)) ?? initialVideoFile;
  const currentVideoFile = selectedVideoFile ?? defaultVideoFile;

  useEffect(() => {
    if (!activeMediaId || selectedVideoFile) {
      return;
    }
    // At most one re-read per selected id per workspace while mounted: an id
    // that is still missing afterwards (e.g. a stale id persisted from another
    // workspace, or a deleted file) never triggers repeated requests.
    const attempts = refreshAttempts.current;
    const attemptKey = `${workspaceId}:${activeMediaId}`;
    if (attempts.has(attemptKey)) {
      return;
    }
    attempts.add(attemptKey);
    const basedOn = initialMaterials;
    const controller = new AbortController();
    let finished = false;
    fetch(`/api/workspaces/${workspaceId}/files`, { signal: controller.signal })
      .then((response) => (response.ok ? response.json() : null))
      .then((data: unknown) => {
        finished = true;
        if (Array.isArray(data)) {
          setRefreshedMaterials({ basedOn, materials: data as MaterialSummary[] });
        }
      })
      .catch(() => {
        // Network failure or abort: keep the materials we already have; the
        // video panel keeps its current (valid) fallback.
        finished = true;
      });
    return () => {
      if (!finished) {
        // Interrupted before an answer (e.g. a newer server snapshot arrived,
        // or a dev-mode effect re-run): allow a later attempt.
        attempts.delete(attemptKey);
        controller.abort();
      }
    };
  }, [activeMediaId, selectedVideoFile, initialMaterials, workspaceId]);

  // DF-03b (mobile): below `md:` only the active tab's panel is visible, so a
  // video citation clicked in the AI Tutor tab used to select/seek a video the
  // user could not see. While the AI Tutor tab is active, a change of the
  // selected video, or an external seek (a jump larger than VideoPlayer's own
  // seek threshold — playback of a hidden player only advances in small
  // timeupdate steps), switches to the Video tab. PDF citations touch neither
  // value, so they never switch tabs. At `md:` and above every panel is always
  // visible and `activeTab` has no visual effect, so desktop is unchanged.
  useEffect(() => {
    if (activeTab !== "chat") {
      return;
    }
    const stopWatchingMedia = useAppStore.subscribe(
      (state) => state.video.activeMediaId,
      (mediaId) => {
        if (mediaId) {
          setActiveTab("video");
        }
      }
    );
    const stopWatchingSeeks = useAppStore.subscribe(
      (state) => state.video.currentTimestamp,
      (timestamp, previous) => {
        if (Math.abs(timestamp - previous) > EXTERNAL_SEEK_THRESHOLD_SECONDS) {
          setActiveTab("video");
        }
      }
    );
    return () => {
      stopWatchingMedia();
      stopWatchingSeeks();
    };
  }, [activeTab]);

  function panelClasses(tabId: TabId) {
    return activeTab === tabId ? "block" : "hidden md:block";
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="md:hidden">
        <TabNavigation
          tabs={TABS as unknown as { id: string; label: string }[]}
          activeTab={activeTab}
          onChange={(id) => setActiveTab(id as TabId)}
          panelIdFor={(id) => `panel-${id}`}
        />
      </div>

      <div className="flex flex-col gap-4">
        {/* Primary learning area: Video + AI Tutor side by side at md+.
            Two columns, not three sharing one row — this is the actual
            fix for Chat collapsing into an unusably narrow column: Chat
            now gets roughly half the row's width instead of ~28% of a
            three-way split.
            Side by side only from `xl:` (1280px): between 768px and 1279px
            half a row left the message list ~110-250px wide next to the
            conversation history (answers wrapped a few letters per line),
            so there the two panels stack, each at full width. */}
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          <div
            id="panel-video"
            role="tabpanel"
            aria-labelledby="tab-video"
            className={panelClasses("video")}
          >
            <PanelErrorBoundary panelName="Video">
              <Card className="flex flex-col overflow-hidden border-border/70 md:h-full md:min-h-[500px]">
                <CardHeader className="border-b border-border/60 bg-card/60">
                  <CardTitle className="truncate" title={currentVideoFile ? currentVideoFile.originalName : undefined}>
                    {currentVideoFile ? currentVideoFile.originalName : "Current Lesson"}
                  </CardTitle>
                </CardHeader>
                <CardContent className="flex flex-1 flex-col justify-center bg-gradient-to-b from-transparent to-black/10 p-4 md:p-6">
                  {currentVideoFile ? (
                    <VideoPlayer
                      fileId={currentVideoFile.id}
                      type={currentVideoFile.type as "video" | "youtube_url"}
                      storageUrl={currentVideoFile.storageUrl}
                      title={currentVideoFile.originalName}
                    />
                  ) : (
                    <EmptyState
                      icon={Film}
                      title="No lesson video yet"
                      description="Upload an MP4 or add a YouTube video to start learning."
                      compact
                      className="border-none"
                    />
                  )}
                </CardContent>
              </Card>
            </PanelErrorBoundary>
          </div>

          <div
            id="panel-chat"
            role="tabpanel"
            aria-labelledby="tab-chat"
            className={panelClasses("chat")}
          >
            <PanelErrorBoundary panelName="Chat">
              {/* Phase 6K: was `md:h-full md:min-h-[500px]` — `h-full`
                  needs a definite-height ancestor to actually cap
                  anything, and this grid row's height is auto/content-
                  driven, so it did nothing on desktop: a long AI answer
                  grew this Card (and the whole grid row, and the page)
                  instead of scrolling inside ChatPanel's own internal
                  `overflow-y-auto` region (components/chat/ChatPanel.tsx
                  already has that region — it just had no bounded
                  height to scroll within). A real fixed height, matching
                  the pattern already used on mobile, actually bounds it;
                  the Video panel (which keeps `md:h-full`) stretches to
                  match via the grid's default `align-items: stretch`. */}
              <Card className="flex h-[500px] flex-col overflow-hidden border-border/70 md:h-[640px]">
                {/* Network Intelligence (ported from the original Team 4C
                    project): the header is now a row so the compact
                    network-status pill sits beside the title (fixed h-7,
                    so it causes no layout shift as the status changes).
                    The title itself is unchanged. */}
                <CardHeader className="@container flex-row items-center justify-between gap-3 space-y-0 border-b border-border/60 bg-card/60">
                  <CardTitle className="flex items-center gap-2">
                    <span className="flex h-6 w-6 items-center justify-center rounded-md bg-gradient-to-br from-brand-indigo/30 to-brand-violet/20 text-brand-indigo">
                      <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                    </span>
                    AI Tutor
                  </CardTitle>
                  <NetworkStatusIndicator panelHost={networkPanelHost} labelVisibility="container" />
                </CardHeader>
                {/* Empty unless the network panel is open: it then pushes the
                    chat down instead of floating over it. */}
                <div ref={setNetworkPanelHost} />
                {/* Conversation history rail + the existing Chat panel,
                    side by side within the same card — the sidebar reuses
                    ui.sidebarOpen (store/appStore.ts) to collapse without
                    shrinking ChatPanel's own usable width below what it
                    already had before this rail existed. */}
                <div className="flex min-h-0 flex-1">
                  <ConversationSidebar workspaceId={workspaceId} />
                  <div className="min-w-0 flex-1">
                    <ChatPanel workspaceId={workspaceId} />
                  </div>
                </div>
              </Card>
            </PanelErrorBoundary>
          </div>
        </div>

        {/* Learning Materials: supporting content, full width below the
            primary Video/Chat area rather than squeezed into a third
            column. */}
        <div
          id="panel-files"
          role="tabpanel"
          aria-labelledby="tab-files"
          className={panelClasses("files")}
        >
          <PanelErrorBoundary panelName="Files">
            <WorkspaceFiles workspaceId={workspaceId} initialMaterials={initialMaterials} />
          </PanelErrorBoundary>
        </div>
      </div>
    </div>
  );
}
