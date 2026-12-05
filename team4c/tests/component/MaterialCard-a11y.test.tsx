import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FileText } from "lucide-react";

import { MaterialCard } from "@/components/shared/MaterialCard";
import type { MaterialSummary } from "@/components/shared/workspace-files";

/**
 * Task 7 (browser E2E): each material card's delete button was announced only as "Delete", so with
 * several materials a screen-reader user could not tell which file a button removes. It now names the
 * file ("Delete notes.pdf"), like the workspace and conversation delete buttons, and still starts with
 * the visible word.
 */
function material(id: string, name: string, status: MaterialSummary["status"] = "ready"): MaterialSummary {
  return { id, originalName: name, type: "pdf", status, processingError: null, storageUrl: `/x/${id}`, createdAt: "2026-11-19T00:00:00.000Z", sizeBytes: 1000 };
}

function renderCard(m: MaterialSummary, onDelete = vi.fn(), isDeleting = false) {
  return render(
    <MaterialCard material={m} icon={FileText} typeLabel="PDF" sizeLabel="1 KB" dateLabel="Nov 19, 2026"
      onSelect={vi.fn()} onDelete={onDelete} isDeleting={isDeleting} onRetryIngestion={vi.fn()} isRetrying={false} />
  );
}

describe("MaterialCard delete button accessible name", () => {
  it("names the file it deletes, so two cards have distinct buttons", () => {
    renderCard(material("a", "velmora-notes.pdf"));
    renderCard(material("b", "brasko-notes.pdf"));
    expect(screen.getByRole("button", { name: "Delete velmora-notes.pdf" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete brasko-notes.pdf" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
  });

  it("still calls onDelete with that material and keeps the visible text", async () => {
    const onDelete = vi.fn();
    const m = material("a", "velmora-notes.pdf");
    renderCard(m, onDelete);
    const button = screen.getByRole("button", { name: "Delete velmora-notes.pdf" });
    expect(button).toHaveTextContent("Delete");
    await userEvent.setup().click(button);
    expect(onDelete).toHaveBeenCalledWith(m);
  });

  it("announces the in-progress state with the file name", () => {
    renderCard(material("a", "velmora-notes.pdf"), vi.fn(), true);
    expect(screen.getByRole("button", { name: "Deleting velmora-notes.pdf" })).toBeDisabled();
  });
});
