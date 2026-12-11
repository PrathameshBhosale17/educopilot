"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { FileText, Film, Link as LinkIcon, Plus, Upload } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/shared/EmptyState";
import { MaterialCard } from "@/components/shared/MaterialCard";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/store/useToastStore";
import { useAppStore, type UploadState } from "@/store/appStore";
import { UploadTracker } from "@/components/files/UploadTracker";
import { UploadNetworkNotice } from "@/components/network/NetworkNotice";
import { isNetworkError } from "@/components/chat/OfflineQueue";
import { NETWORK_ERROR_MESSAGE, SERVER_ERROR_MESSAGE, isServerErrorStatus } from "@/lib/networkErrors";
import { reportNetworkFailure, reportNetworkSuccess } from "@/lib/networkMonitor";
import { isMp4File, validateUploadedFile } from "@/lib/validation";
import { useHydrated } from "@/hooks/useHydrated";

export interface MaterialSummary {
  id: string;
  originalName: string;
  type: "pdf" | "video" | "youtube_url";
  status: "uploading" | "processing" | "ready" | "failed";
  processingError: string | null;
  createdAt: string;
  /**
   * Added for Accion Labs Step 4 (Video_Player): the client previously had
   * no way to know where a file's actual playable bytes/URL live.
   * Required for Requirement 4.1 (playback of workspace MP4s and YouTube
   * URLs) — without it, VideoPlayer would have no `src` to play. Purely
   * additive; does not change WorkspaceFiles' own UI or behavior.
   */
  storageUrl: string;
  /**
   * Added for Accion Labs Requirement 5.6 (File_Manager must display file
   * size). Null for youtube_url materials, which have no local bytes.
   */
  sizeBytes: number | null;
}

interface WorkspaceFilesProps {
  workspaceId: string;
  initialMaterials: MaterialSummary[];
}

// The file tab takes a PDF or an MP4 (the backend transcribes an MP4's speech
// with timestamps); the material type is chosen from the selected file.
type MaterialTab = "pdf" | "youtube_url";

const TAB_LABEL: Record<MaterialTab, string> = {
  pdf: "Upload PDF or MP4",
  youtube_url: "Add YouTube URL",
};

const TYPE_ICON: Record<MaterialSummary["type"], React.ComponentType<{ className?: string }>> = {
  pdf: FileText,
  video: Film,
  // lucide-react no longer ships brand icons (e.g. a literal YouTube logo)
  // in this version — a generic external-link icon communicates "this
  // points somewhere else" without depending on a specific brand's mark.
  youtube_url: LinkIcon,
};

const TYPE_LABEL: Record<MaterialSummary["type"], string> = {
  pdf: "PDF",
  video: "MP4",
  youtube_url: "YouTube",
};

/** Stage 10 — how often to re-check a still-processing material's real
 * server-side status. See the polling `useEffect` in `WorkspaceFiles`
 * for why this exists. */
const LEARNING_MATERIALS_POLL_INTERVAL_MS = 4000;

/** Requirement 5.6 — file size display. Null (YouTube URLs) renders nothing. */
function formatBytes(bytes: number | null): string | null {
  if (bytes === null || bytes === undefined) {
    return null;
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Requirement 5.6 — upload date display.
 *
 * Uses an EXPLICIT locale ("en-US"), not `undefined`. Passing `undefined`
 * lets `Intl.DateTimeFormat` fall back to the runtime's default locale —
 * which is the Node.js server process's locale during SSR, but the
 * browser's own locale setting during client-side rendering. Those two
 * can genuinely differ (e.g. server defaults to en-US → "Aug 28, 2026";
 * a browser set to en-GB → "28 Aug 2026"), which is exactly the textbook
 * cause of a React hydration mismatch on locale-dependent formatting.
 * Pinning the locale explicitly makes the output identical on both sides
 * regardless of either environment's actual locale configuration.
 */
export function formatUploadDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

/**
 * Client component handling the three material-input modes and the
 * existing-materials list. Mirrors the create/delete + router.refresh()
 * pattern already used by WorkspaceDashboard (Phase 5) for consistency.
 */
export function WorkspaceFiles({ workspaceId, initialMaterials }: WorkspaceFilesProps) {
  const router = useRouter();
  /**
   * Stage 10 — closes a live-reproduced hydration race: "Add Material"
   * (below) could silently swallow the very first click on a
   * freshly-loaded workspace page. See hooks/useHydrated.ts's own
   * docstring for the full mechanism.
   */
  const hydrated = useHydrated();
  const [materials, setMaterials] = useState(initialMaterials);
  // Reactive subscription (not getState()) so the UI actually re-renders as
  // xhr.upload.onprogress fires — getState() elsewhere in this file is used
  // only inside event handlers/callbacks, where a snapshot read is correct.
  const uploads = useAppStore((state) => state.uploads);
  // Only this workspace's in-progress uploads (see UploadState.workspaceId).
  const workspaceUploads = Object.values(uploads).filter((upload) => upload.workspaceId === workspaceId);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<MaterialTab>("pdf");
  const [youtubeUrl, setYoutubeUrl] = useState("");
  const [selectedFile, setSelectedFile] = useState<globalThis.File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<MaterialSummary | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  // Task 13 — the existing material a YouTube submission turned out to duplicate (same video id in this
  // workspace). Shown inside the dialog with a way to open it; never a second card.
  const [duplicateMaterialId, setDuplicateMaterialId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const hasPendingMaterial = materials.some(
    (material) => material.status === "uploading" || material.status === "processing"
  );

  /**
   * Stage 10 — fixes the reported "Learning Materials panel refresh"
   * bug. `materials` above is seeded ONCE from `initialMaterials` via a
   * plain `useState` initializer, which React never re-runs on a later
   * prop change. Every `router.refresh()` call elsewhere in this file
   * re-fetches the server component tree and produces a fresh
   * `initialMaterials` prop, but nothing here ever synced that new
   * value into `materials` — so a material whose Team A ingestion
   * finishes asynchronously (processing -> ready/failed), often well
   * after the upload request itself already returned, stayed stuck
   * showing "processing" until the user did a full hard reload
   * (remounting this component from scratch). That produced exactly the
   * reported "intermittent" symptom: it looked fine immediately after
   * an action that ALSO called `setMaterials` directly, but not
   * otherwise, and never resolved on its own no matter how long the
   * user waited.
   *
   * Fix: poll the same `GET /api/workspaces/{id}/files` endpoint
   * `initialMaterials` itself came from, but only while at least one
   * material is still non-terminal ("uploading"/"processing"). The
   * effect only ever STARTS the interval while `hasPendingMaterial` is
   * true (so a workspace where everything is already ready/failed never
   * makes a single poll request), but each tick decides for itself,
   * from the data it JUST fetched, whether to `clearInterval` — rather
   * than waiting for a React re-render to flip `hasPendingMaterial` and
   * tear the effect down. Stopping on the freshly-fetched data directly
   * means this can't fire one tick too many depending on how quickly
   * React happens to re-render after `setMaterials`.
   */
  useEffect(() => {
    if (!hasPendingMaterial) {
      return;
    }
    const intervalId = setInterval(async () => {
      try {
        const response = await fetch(`/api/workspaces/${workspaceId}/files`);
        if (!response.ok) {
          return;
        }
        const data: MaterialSummary[] = await response.json();
        setMaterials(data);
        const stillPending = data.some(
          (material) => material.status === "uploading" || material.status === "processing"
        );
        if (!stillPending) {
          clearInterval(intervalId);
        }
      } catch {
        // Transient network hiccup — the next tick tries again; a
        // background poll never surfaces an error toast.
      }
    }, LEARNING_MATERIALS_POLL_INTERVAL_MS);

    return () => clearInterval(intervalId);
  }, [workspaceId, hasPendingMaterial]);

  function resetForm() {
    setYoutubeUrl("");
    setSelectedFile(null);
    setError(null);
    setDuplicateMaterialId(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  /**
   * Performs the actual XHR-based upload for a PDF/MP4 material, tracked
   * via the App_Store's `uploads` domain (Task 1.1 — reused as-is, not
   * duplicated). Used both for the initial submit and for Retry, so a
   * failed upload can be re-attempted with the exact same File object
   * without the user reselecting it (Property 18).
   *
   * XMLHttpRequest is used instead of fetch specifically because fetch
   * provides no browser upload-progress events — `xhr.upload.onprogress`
   * is the only way to get real, byte-driven percentage/ETA (Requirement
   * 5.2), not a timer or animation standing in for one.
   *
   * Stage 9: `uploadId` (already a `crypto.randomUUID()` minted once per
   * logical upload attempt in handleSubmit, and — critically — the SAME
   * id `handleRetry` reuses rather than regenerating) is sent to the
   * server as `uploadIdempotencyKey`. This is what lets the server tell
   * "this is a retry of an attempt whose response never reached the
   * browser" apart from "this is a brand-new upload", and reuse the
   * already-created File/already-stored bytes instead of duplicating
   * them (see lib/ingestion.ts's `resolveUploadedFile`) — no new field or
   * identifier was introduced client-side for this.
   */
  function uploadFile(uploadId: string, file: globalThis.File, materialType: "pdf" | "video") {
    const startTime = Date.now();

    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/workspaces/${workspaceId}/files`);

    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) {
        return;
      }
      const progress = (event.loaded / event.total) * 100;
      const elapsedSeconds = (Date.now() - startTime) / 1000;
      // "Calculating…" (null) until there's enough real data to derive a
      // meaningful rate — avoids a divide-by-zero and wild first-tick
      // estimates, per the "do not invent unrealistic ETA values" rule.
      const estimatedTimeRemaining =
        event.loaded > 0 && elapsedSeconds > 0.2
          ? (event.total - event.loaded) / (event.loaded / elapsedSeconds)
          : null;

      useAppStore.getState().updateUpload(uploadId, { progress, estimatedTimeRemaining });
    };

    xhr.onload = () => {
      // Network Intelligence (ported from the original Team 4C project):
      // any HTTP response (even an error status) means the network
      // reached the server.
      reportNetworkSuccess();

      let data: {
        error?: string;
        id?: string;
        originalName?: string;
        status?: MaterialSummary["status"];
        processingError?: string | null;
        reusedExisting?: boolean;
      } | null = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        useAppStore.getState().updateUpload(uploadId, {
          status: "failed",
          error:
            xhr.status === 413
              ? "That file is too large to upload."
              : isServerErrorStatus(xhr.status)
                ? SERVER_ERROR_MESSAGE
                : "Unable to upload material.",
        });
        return;
      }

      if (xhr.status < 200 || xhr.status >= 300) {
        useAppStore.getState().updateUpload(uploadId, {
          status: "failed",
          error: data?.error ?? (isServerErrorStatus(xhr.status) ? SERVER_ERROR_MESSAGE : "Something went wrong."),
        });
        return;
      }

      // Stage 9: the upload TRANSPORT succeeded (2xx) -- the request body
      // was received, bytes were stored, and a File document exists -- but
      // Team A's own ingestion attempt for it may still have failed
      // (app/api/workspaces/[id]/files/route.ts's handOffToTeamA sets
      // `status: "failed"` on that SAME File and still responds 2xx, since
      // the route itself did succeed at creating/storing the material).
      // Previously this branch treated ANY 2xx as unconditional success,
      // which silently misreported a real ingestion failure as "Material
      // added". The file is still real and still added to the list here
      // (its own MaterialCard now offers a "Retry" action for exactly this
      // case), but the toast must not claim success for something that
      // didn't actually finish.
      // Task 8: identical content already in this workspace is reused by the API, so the returned
      // material may already be listed — replace it instead of adding a second card.
      setMaterials((prev) => [data as MaterialSummary, ...prev.filter((m) => m.id !== data?.id)]);
      useAppStore.getState().removeUpload(uploadId);
      if (data?.reusedExisting && data.status !== "failed") {
        toast({
          title: "Already in this workspace",
          description: `This file's content is already here as "${data.originalName}", so it was not added again.`,
        });
      } else if (data?.status === "failed") {
        toast({
          title: "Upload saved, but processing failed",
          description: data.processingError ?? "You can retry processing from the materials list.",
          variant: "destructive",
        });
      } else {
        toast({ title: "Material added", description: data?.originalName, variant: "success" });
      }
      router.refresh();
    };

    xhr.onerror = () => {
      // XHR `error` = the request never reached the server (network-level).
      reportNetworkFailure();
      useAppStore
        .getState()
        .updateUpload(uploadId, { status: "failed", error: NETWORK_ERROR_MESSAGE });
    };

    const formData = new FormData();
    formData.set("type", materialType);
    formData.set("file", file);
    formData.set("uploadIdempotencyKey", uploadId);
    xhr.send(formData);
  }

  function handleRetry(uploadId: string) {
    const upload = useAppStore.getState().uploads[uploadId];
    if (!upload?.fileRef) {
      return;
    }
    useAppStore.getState().updateUpload(uploadId, { status: "uploading", progress: 0, error: undefined });
    uploadFile(uploadId, upload.fileRef, upload.fileType === "pdf" ? "pdf" : "video");
  }

  /**
   * Fixes the reported gap: clicking a ready Learning Materials item
   * previously did nothing at all — there was no interaction wired up,
   * only Delete. This reuses existing mechanisms rather than inventing
   * new ones:
   *   - Video/YouTube: updates the App_Store's existing `activeMediaId`
   *     (Task 1.1's action, already consumed by VideoPlayer/
   *     WorkspaceDashboardShell) — no new state introduced.
   *   - PDF: opens the material's real, workspace-authorized `storageUrl`
   *     in a new tab, the exact same technique already used by
   *     SourceAttribution's PDF citations (components/chat/
   *     SourceAttribution.tsx) — not a new PDF-viewing mechanism.
   * Only ever invoked for `status === "ready"` materials (enforced at the
   * call site below), so processing/failed/uploading items are never
   * selectable — matching the "only ready/valid materials" requirement.
   */
  function handleSelectMaterial(material: MaterialSummary) {
    if (material.type === "pdf") {
      window.open(material.storageUrl, "_blank", "noopener,noreferrer");
      return;
    }
    useAppStore.getState().setActiveMedia(material.id);
  }

  /** Task 13 — opens the existing material a duplicate submission pointed at, and closes the dialog. */
  function handleOpenDuplicate(material: MaterialSummary) {
    handleSelectMaterial(material);
    resetForm();
    setDialogOpen(false);
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setDuplicateMaterialId(null);

    if (activeTab === "youtube_url") {
      // YouTube has no bytes to track upload progress for — this path is a
      // small JSON-ish POST, so the existing fetch-based flow is kept
      // exactly as-is rather than routed through the upload tracker.
      setIsSubmitting(true);
      try {
        const formData = new FormData();
        formData.set("type", "youtube_url");
        formData.set("youtubeUrl", youtubeUrl);
        // Stage 9 — same idempotency mechanism as the PDF/MP4 path
        // (see uploadFile's own doc comment): guards against this exact
        // submission being duplicated by an ambiguous network failure.
        // A fresh key each submit is correct here (unlike uploadFile,
        // there is no retry-with-the-same-attempt concept for this
        // fetch-based path — the button is simply re-enabled on failure
        // for the user to resubmit, which is a new attempt).
        formData.set("uploadIdempotencyKey", crypto.randomUUID());

        const response = await fetch(`/api/workspaces/${workspaceId}/files`, {
          method: "POST",
          body: formData,
        });
        reportNetworkSuccess();

        let data: {
          error?: string;
          id?: string;
          originalName?: string;
          status?: MaterialSummary["status"];
          processingError?: string | null;
          reusedExisting?: boolean;
          duplicate?: boolean;
          existingFile?: MaterialSummary;
        } | null = null;
        try {
          data = await response.json();
        } catch {
          setError(isServerErrorStatus(response.status) ? SERVER_ERROR_MESSAGE : "Unable to add material. Please try again.");
          return;
        }

        // Task 13 — the same video is already in this workspace (by video id, whatever URL form was
        // used). 409: it is still being added; 2xx + reusedExisting: it was there already. Either way
        // the existing material is shown in place (never a second card) and the dialog offers to open it.
        const existing =
          response.status === 409 && data?.duplicate && data.existingFile
            ? data.existingFile
            : response.ok && data?.reusedExisting && data.id
              ? (data as MaterialSummary)
              : null;
        if (existing) {
          setMaterials((prev) => [existing, ...prev.filter((m) => m.id !== existing.id)]);
          setDuplicateMaterialId(existing.id);
          return;
        }

        if (!response.ok) {
          setError(data?.error ?? (isServerErrorStatus(response.status) ? SERVER_ERROR_MESSAGE : "Something went wrong."));
          return;
        }

        setMaterials((prev) => [data as MaterialSummary, ...prev.filter((m) => m.id !== data?.id)]);
        resetForm();
        setDialogOpen(false);
        // Task 4: same rule as the PDF path (uploadFile). The route answers
        // 2xx with `status: "failed"` when the backend could not ingest the
        // video (unavailable, no captions, YouTube unreachable); that must
        // not be announced as success.
        if (data?.status === "failed") {
          toast({
            title: "Link saved, but processing failed",
            description: data.processingError ?? "You can retry processing from the materials list.",
            variant: "destructive",
          });
        } else {
          toast({ title: "Material added", description: data?.originalName, variant: "success" });
        }
        router.refresh();
      } catch (submitError) {
        if (isNetworkError(submitError)) {
          reportNetworkFailure();
          setError(NETWORK_ERROR_MESSAGE);
        } else {
          setError("Something went wrong. Please try again.");
        }
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    // Requirement 5.4: validate type/size BEFORE initiating the upload —
    // previously this only happened server-side, after the request (and
    // for a large file, a meaningful amount of upload time) had already
    // started. validateUploadedFile() is the same pure function the API
    // route uses, so client and server agree on what's valid.
    if (!selectedFile) {
      setError("Choose a file first.");
      return;
    }
    const materialType = isMp4File(selectedFile) ? "video" : "pdf";
    const { valid, error: validationError } = validateUploadedFile(selectedFile, materialType);
    if (!valid) {
      setError(validationError ?? "Invalid file.");
      return;
    }

    const uploadId = crypto.randomUUID();
    const uploadRecord: UploadState = {
      id: uploadId,
      workspaceId,
      fileName: selectedFile.name,
      fileType: materialType === "video" ? "mp4" : "pdf",
      fileSize: selectedFile.size,
      uploadDate: new Date(),
      progress: 0,
      estimatedTimeRemaining: null,
      status: "uploading",
      fileRef: selectedFile,
    };
    useAppStore.getState().addUpload(uploadId, uploadRecord);

    uploadFile(uploadId, selectedFile, materialType);
    resetForm();
    setDialogOpen(false);
  }

  async function handleConfirmDelete() {
    if (!pendingDelete) return;
    const { id, originalName } = pendingDelete;
    setDeletingId(id);

    try {
      const response = await fetch(`/api/workspaces/${workspaceId}/files/${id}`, {
        method: "DELETE",
      });

      if (!response.ok) {
        toast({
          title: "Couldn't delete material",
          description: "Please try again.",
          variant: "destructive",
        });
        return;
      }

      setMaterials((prev) => prev.filter((material) => material.id !== id));
      toast({ title: "Material deleted", description: originalName });
      router.refresh();
    } catch {
      toast({
        title: "Couldn't delete material",
        description: "Please try again.",
        variant: "destructive",
      });
    } finally {
      setDeletingId(null);
      setPendingDelete(null);
    }
  }

  /**
   * Stage 9 — retries Team A ingestion for an already-uploaded material
   * whose status is "failed" (app/api/workspaces/[id]/files/[fileId]/
   * retry/route.ts), without re-uploading any bytes. This is the retry
   * affordance for a failure the upload tracker above never saw at all
   * (e.g. the dialog was already closed, or the page was reloaded, by
   * the time the ingestion failure happened or was noticed) — see
   * MaterialCard's own "Retry" button, rendered only for `status ===
   * "failed"` and disabled for the duration of this request
   * (`retryingId`), so a rapid double-click can't fire it twice.
   */
  async function handleRetryIngestion(material: MaterialSummary) {
    setRetryingId(material.id);

    try {
      const response = await fetch(`/api/workspaces/${workspaceId}/files/${material.id}/retry`, {
        method: "POST",
      });

      let data: (MaterialSummary & { error?: string }) | null = null;
      try {
        data = await response.json();
      } catch {
        toast({ title: "Couldn't retry processing", description: "Please try again.", variant: "destructive" });
        return;
      }

      if (!response.ok) {
        toast({
          title: "Couldn't retry processing",
          description: data?.error ?? "Please try again.",
          variant: "destructive",
        });
        return;
      }

      setMaterials((prev) => prev.map((existing) => (existing.id === material.id ? (data as MaterialSummary) : existing)));
      if (data?.status === "ready") {
        toast({ title: "Material processed", description: material.originalName, variant: "success" });
      } else {
        toast({
          title: "Processing failed again",
          description: data?.processingError ?? "Please try again later.",
          variant: "destructive",
        });
      }
      router.refresh();
    } catch {
      toast({ title: "Couldn't retry processing", description: "Please try again.", variant: "destructive" });
    } finally {
      setRetryingId(null);
    }
  }

  // Read from the live list, so the notice follows the existing material's status as polling updates it.
  const duplicateMaterial = duplicateMaterialId
    ? materials.find((material) => material.id === duplicateMaterialId) ?? null
    : null;

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <CardTitle>Learning Materials</CardTitle>
        <Dialog
          open={dialogOpen}
          onOpenChange={(open) => {
            setDialogOpen(open);
            if (!open) resetForm();
          }}
        >
          <DialogTrigger asChild>
            <Button size="sm" disabled={!hydrated}>
              <Plus className="h-4 w-4" />
              Add Material
            </Button>
          </DialogTrigger>
          <DialogContent>
            <form onSubmit={handleSubmit}>
              <DialogHeader>
                <DialogTitle>Add course material</DialogTitle>
                <DialogDescription>
                  Upload a PDF or an MP4 video, or link a YouTube video.
                </DialogDescription>
              </DialogHeader>

              <div className="flex gap-2 py-4">
                {(Object.keys(TAB_LABEL) as MaterialTab[]).map((tab) => (
                  <Button
                    key={tab}
                    type="button"
                    size="sm"
                    variant={activeTab === tab ? "default" : "outline"}
                    onClick={() => {
                      setActiveTab(tab);
                      setError(null);
                      setDuplicateMaterialId(null);
                    }}
                  >
                    {TAB_LABEL[tab]}
                  </Button>
                ))}
              </div>

              {activeTab === "youtube_url" ? (
                <div key="youtube-url-field" className="flex flex-col gap-1.5">
                  <Label htmlFor="youtube-url">YouTube URL</Label>
                  <Input
                    id="youtube-url"
                    placeholder="https://www.youtube.com/watch?v=..."
                    value={youtubeUrl}
                    onChange={(e) => {
                      setYoutubeUrl(e.target.value);
                      setDuplicateMaterialId(null);
                    }}
                    aria-invalid={!!error}
                  />
                </div>
              ) : (
                <div key="file-upload-field" className="flex flex-col gap-1.5">
                  <Label htmlFor="material-file">PDF or MP4 file</Label>
                  <Input
                    id="material-file"
                    ref={fileInputRef}
                    type="file"
                    accept="application/pdf,.pdf,video/mp4,.mp4"
                    onChange={(e) => {
                      const file = e.target.files?.[0] ?? null;
                      setSelectedFile(file);
                      setError(null);
                    }}
                    aria-invalid={!!error}
                  />
                </div>
              )}

              {/* Network Intelligence: informational only — never blocks the upload. */}
              <UploadNetworkNotice className="mt-3" />

              {error ? <p className="mt-2 text-xs text-destructive">{error}</p> : null}

              {isSubmitting && activeTab === "youtube_url" ? (
                <p role="status" className="mt-2 text-xs text-muted-foreground">
                  Getting the video&apos;s text. If YouTube&apos;s captions can&apos;t be used (or aren&apos;t in English), the
                  speech is transcribed on this computer — this can take several minutes for a long lecture.
                </p>
              ) : null}

              {duplicateMaterial ? (
                <div role="status" className="mt-3 flex flex-col gap-2 rounded-md border border-border bg-muted/40 p-3 text-sm">
                  <p className="font-medium">This video is already in this workspace.</p>
                  <p className="break-all text-xs text-muted-foreground">
                    It was added as &ldquo;{duplicateMaterial.originalName}&rdquo;, so it was not added again.{" "}
                    {duplicateMaterial.status === "ready"
                      ? null
                      : duplicateMaterial.status === "failed"
                        ? "Its processing failed earlier. Use Retry on its card in Learning Materials."
                        : "It is still being processed and will be available shortly."}
                  </p>
                  {duplicateMaterial.status === "ready" ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="self-start"
                      onClick={() => handleOpenDuplicate(duplicateMaterial)}
                    >
                      Open existing video
                    </Button>
                  ) : null}
                </div>
              ) : null}

              <DialogFooter className="mt-4">
                <Button type="submit" disabled={isSubmitting}>
                  {isSubmitting ? "Adding…" : "Add Material"}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {workspaceUploads.length > 0 ? (
          <div className="flex flex-col gap-2">
            {workspaceUploads.some((upload) => upload.status === "uploading") ? (
              <UploadNetworkNotice />
            ) : null}
            {workspaceUploads.map((upload) => (
              <UploadTracker key={upload.id} upload={upload} onRetry={handleRetry} />
            ))}
          </div>
        ) : null}

        {materials.length === 0 && workspaceUploads.length === 0 ? (
          <EmptyState
            icon={Upload}
            title="No materials yet"
            description="Upload a PDF or add a YouTube link to get started."
            compact
          />
        ) : (
          materials.map((material) => (
            <MaterialCard
              key={material.id}
              material={material}
              icon={TYPE_ICON[material.type]}
              typeLabel={TYPE_LABEL[material.type]}
              sizeLabel={formatBytes(material.sizeBytes)}
              dateLabel={formatUploadDate(material.createdAt)}
              onSelect={handleSelectMaterial}
              onDelete={(m) => setPendingDelete(m)}
              isDeleting={deletingId === material.id}
              onRetryIngestion={handleRetryIngestion}
              isRetrying={retryingId === material.id}
            />
          ))
        )}
      </CardContent>

      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this material?</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDelete
                ? `"${pendingDelete.originalName}" will be permanently removed from this workspace. This cannot be undone.`
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleConfirmDelete}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
