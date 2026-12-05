/**
 * Re-sends one workspace's materials through ingestion, the same way the "Retry" button does
 * (lib/ingestion.ts handOffToTeamA), for materials whose "Ready" status was recorded by an older
 * version of the project and that the integrated backend has never indexed.
 *
 *   npx tsx --env-file=.env.local scripts/reprocess-materials.ts <workspaceId> [--failed-only]
 *
 * --failed-only re-sends only materials currently marked "failed" (e.g. a YouTube video whose captions
 * YouTube refused temporarily); "Ready" ones are left alone.
 *
 * Per material:
 *   - YouTube link                     -> re-processed
 *   - PDF whose stored file exists     -> re-processed
 *   - PDF/MP4 whose file is missing    -> marked "failed" with a clear "upload it again" message
 *   - MP4 whose stored file exists     -> re-processed (the backend transcribes its speech)
 * A JSON backup of every record's previous status is written to ../data/qa/ first. Nothing is deleted.
 */
import { existsSync, mkdirSync, writeFileSync } from "fs";
import path from "path";

import mongoose, { Types } from "mongoose";

import { handOffToTeamA } from "../lib/ingestion";
import { connectToDatabase } from "../lib/mongodb";
import { FileModel } from "../models/File";
import { WorkspaceModel } from "../models/Workspace";
import { resolveLocalStoragePath } from "../services/storage";

const MISSING_FILE_MESSAGE =
  "The original file is no longer stored on this computer. Delete this item and upload the file again.";

async function main() {
  const workspaceId = process.argv[2];
  const failedOnly = process.argv.includes("--failed-only");
  if (!workspaceId || !Types.ObjectId.isValid(workspaceId)) {
    console.error("Usage: npx tsx --env-file=.env.local scripts/reprocess-materials.ts <workspaceId>");
    process.exit(2);
  }

  await connectToDatabase();
  const workspace = await WorkspaceModel.findById(workspaceId);
  if (!workspace) {
    console.error("Workspace not found.");
    process.exit(2);
  }

  const files = await FileModel.find({ workspaceId });
  const backupDir = path.resolve(process.cwd(), "..", "data", "qa");
  mkdirSync(backupDir, { recursive: true });
  const backupPath = path.join(backupDir, `materials-backup-${workspaceId}-${Date.now()}.json`);
  writeFileSync(
    backupPath,
    JSON.stringify(
      files.map((f) => ({ id: String(f._id), originalName: f.originalName, type: f.type, status: f.status, processingError: f.processingError })),
      null,
      1
    )
  );
  console.log(`Backup of ${files.length} records: ${backupPath}`);

  const userId = String(workspace.userId);
  for (const file of files) {
    const label = `${file.type.padEnd(11)} ${file.originalName}`;
    const isStoredFile = file.type === "pdf" || file.type === "video";
    const storedPath = isStoredFile && file.publicId ? resolveLocalStoragePath(workspaceId, file.publicId) : null;

    if (isStoredFile && file.type === "pdf" && (!storedPath || !existsSync(storedPath))) {
      file.status = "failed";
      file.processingError = MISSING_FILE_MESSAGE;
      await file.save();
      console.log(`missing file   ${label}`);
      continue;
    }

    if (failedOnly && file.status !== "failed") {
      console.log(`kept (${file.status})  ${label}`);
      continue;
    }

    // processing/uploading items are left to the app's own lease recovery
    if (file.status === "processing" || file.status === "uploading") {
      console.log(`skipped (${file.status}) ${label}`);
      continue;
    }

    // handOffToTeamA only takes over a File in the status it observed; start from "failed" like Retry does.
    file.status = "failed";
    await file.save();
    const result = await handOffToTeamA(file, userId);
    console.log(`${result.status.padEnd(14)} ${label}${result.processingError ? `  (${result.processingError})` : ""}`);
  }

  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error(error instanceof Error ? error.message : error);
  await mongoose.disconnect();
  process.exit(1);
});
