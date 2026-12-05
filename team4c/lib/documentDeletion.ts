import { getTeamAService } from "@/services/teamA";

/**
 * Integration audit fix (2026-10-29). Deleting a File (or a whole
 * workspace) in Team 4C used to remove only MongoDB records and stored
 * bytes; the document's chunks stayed in Team A/B's index and kept being
 * retrieved and cited. Every delete route now calls this FIRST and only
 * removes 4C's own records once Team A/B confirms the document is gone, so
 * a failure never leaves a "deleted" file that is still answerable (the
 * user can simply retry the delete).
 *
 * Round 5: documents are removed ONE AT A TIME. Sending them in parallel
 * made the backend's embedded vector store fail (sqlite3.OperationalError,
 * 500) and the workspace delete answer 502 on the live laptop stack. The
 * backend now also serializes its vector-store access; this keeps 4C from
 * depending on that and stops at the first failure.
 *
 * `workspaceId` must already have been confirmed by the caller's own
 * assertOwnership() call, exactly like handOffToTeamA() in lib/ingestion.ts.
 */
export class DocumentDeletionError extends Error {
  constructor() {
    super("The material could not be removed from the search index.");
  }
}

export async function removeFromRetrieval(documentIds: string[], userId: string, workspaceId: string): Promise<void> {
  const teamA = getTeamAService();
  if (!teamA?.deleteDocument || documentIds.length === 0) {
    return;
  }
  const deleteDocument = teamA.deleteDocument.bind(teamA);
  for (const documentId of documentIds) {
    try {
      await deleteDocument(documentId, { sub: userId, workspace_id: workspaceId });
    } catch {
      throw new DocumentDeletionError();
    }
  }
}
