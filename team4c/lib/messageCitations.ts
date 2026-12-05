import type { Message as MessageDoc } from "@/models/Message";
import type { SourceAttribution } from "@/store/appStore";

/** Workspace files by id, as loaded once per request ({originalName, storageUrl}). */
export type WorkspaceFileIndex = Map<string, { originalName: string; storageUrl: string }>;

/**
 * (Task 19: moved here unchanged from app/api/conversations/[id]/messages/route.ts so the chat route can
 * replay a stored answer with exactly the same rules.)
 *
 * Restores one persisted `Message.citations[]` entry (the narrow
 * `{fileId, type, pageNumber?, timestampSeconds?}` shape `app/api/chat/
 * route.ts` writes) back into the UI-facing `SourceAttribution` shape
 * `components/chat/SourceAttribution.tsx` already renders — the exact
 * same type the live chat stream's `data-citations` part already sends,
 * so a restored conversation needs no new rendering path.
 *
 * Re-applies the SAME "is this file actually in this workspace right
 * now" check `lib/workspaceFilter.ts`'s `filterWorkspaceReferences`
 * already enforces at write time — a citation whose file was deleted, or
 * has since moved to a different workspace, is returned `disabled: true`
 * with no `fileUrl` (the file's real URL is never exposed for something
 * that just failed an authorization/existence check), matching exactly
 * how `SourceAttribution.tsx` already renders a disabled attribution
 * (it only ever reads `sourceFile`/`location` in that branch).
 */
export function restoreCitation(
  citation: NonNullable<MessageDoc["citations"]>[number],
  workspaceFiles: WorkspaceFileIndex
): SourceAttribution {
  const fileId = citation.fileId.toString();
  const isPdf = citation.type === "pdf";
  const location = isPdf ? citation.pageNumber ?? 0 : citation.timestampSeconds ?? 0;
  const file = workspaceFiles.get(fileId);

  if (!file) {
    return {
      type: isPdf ? "pdf_page" : "video_timestamp",
      sourceFile: "Unavailable source",
      fileId,
      location,
      label: "Unavailable source",
      disabled: true,
    };
  }

  return {
    type: isPdf ? "pdf_page" : "video_timestamp",
    sourceFile: file.originalName,
    fileId,
    location,
    label: isPdf ? `${file.originalName}, page ${location}` : `${file.originalName} at ${location}s`,
    fileUrl: file.storageUrl,
    disabled: false,
  };
}

