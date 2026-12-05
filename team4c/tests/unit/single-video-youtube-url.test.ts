import { describe, expect, it } from "vitest";

import { singleVideoYoutubeUrl } from "@/lib/ingestion";

describe("singleVideoYoutubeUrl — the link sent to Team 4A for a YouTube material", () => {
  it("drops playlist parameters (they made the backend walk the whole playlist and fail)", () => {
    expect(
      singleVideoYoutubeUrl("https://www.youtube.com/watch?v=gYmWHvRHu-s&list=PLgUwDviBIf0p4ozDR_kJJkONnb1wdx2Ma&index=90")
    ).toBe("https://www.youtube.com/watch?v=gYmWHvRHu-s");
  });

  it("turns a youtu.be share link into the same plain link", () => {
    expect(singleVideoYoutubeUrl("https://youtu.be/TYo_CUnIWP8?si=abc")).toBe("https://www.youtube.com/watch?v=TYo_CUnIWP8");
  });

  it("leaves an already-plain link unchanged", () => {
    expect(singleVideoYoutubeUrl("https://www.youtube.com/watch?v=aircAruvnKk")).toBe(
      "https://www.youtube.com/watch?v=aircAruvnKk"
    );
  });
});
