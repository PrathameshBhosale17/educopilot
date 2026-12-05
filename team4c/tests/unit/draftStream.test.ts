import { describe, expect, it } from "vitest";

import { DRAFT_PART_TYPE, draftDisplayText, draftPartIdFor, readDraftPart } from "@/lib/draftStream";

describe("draftDisplayText — provisional citation markers are never shown", () => {
  it.each([
    ["removes renumbered markers", "Paging avoids fragmentation [1].", "Paging avoids fragmentation."],
    ["removes raw evidence labels", "Paging [C3] avoids fragmentation [C12].", "Paging avoids fragmentation."],
    ["removes several adjacent markers", "Claim [1][2] here.", "Claim here."],
    ["hides a marker still being typed: '['", "Claim [", "Claim"],
    ["hides a marker still being typed: '[C'", "Claim [C", "Claim"],
    ["hides a marker still being typed: '[1'", "Claim [1", "Claim"],
    ["keeps ordinary bracketed text", "Use array[i] or [see notes].", "Use array[i] or [see notes]."],
    ["keeps numbers and decimals", "Speedup was 3.5x over 2 runs.", "Speedup was 3.5x over 2 runs."],
    ["keeps line breaks", "Line one [1]\nLine two", "Line one\nLine two"],
  ])("%s", (_label, input, expected) => {
    expect(draftDisplayText(input)).toBe(expected);
  });
});

describe("readDraftPart — only well-formed draft parts are used", () => {
  it("reads a delta", () => {
    expect(readDraftPart({ type: DRAFT_PART_TYPE, data: { delta: "text" } })).toEqual({ kind: "delta", text: "text" });
  });

  it("reads a clear", () => {
    expect(readDraftPart({ type: DRAFT_PART_TYPE, data: { clear: true } })).toEqual({ kind: "clear" });
  });

  it.each([
    ["another data part type", { type: "data-citations", data: { delta: "x" } }],
    ["null data", { type: DRAFT_PART_TYPE, data: null }],
    ["a non-string delta", { type: DRAFT_PART_TYPE, data: { delta: 1 } }],
    ["clear not exactly true", { type: DRAFT_PART_TYPE, data: { clear: "yes" } }],
    ["an empty object", { type: DRAFT_PART_TYPE, data: {} }],
  ])("ignores %s", (_label, part) => {
    expect(readDraftPart(part)).toBeNull();
  });
});

describe("draftPartIdFor — the request tag used on draft parts", () => {
  it("uses a plain identifier as-is (the hook's <chatId>::<uuid> format)", () => {
    const id = "6aa1c4d537e42519bd73e1cc#0::3b241101-e2bb-4255-8caf-4136c566a962";
    expect(draftPartIdFor(id)).toBe(id);
  });

  it.each([
    ["a non-string", 42],
    ["undefined", undefined],
    ["an empty string", ""],
    ["unsafe characters", "a b\"<c>"],
    ["an over-long id", "x".repeat(201)],
  ])("replaces %s with a random UUID", (_label, value) => {
    const id = draftPartIdFor(value);
    expect(id).not.toBe(value);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });
});
