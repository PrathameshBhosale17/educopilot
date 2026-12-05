import { beforeEach, describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { ChatNetworkNotice, UploadNetworkNotice } from "@/components/network/NetworkNotice";
import { useNetworkQualityStore } from "@/store/networkQualityStore";
import type { NetworkQuality } from "@/lib/networkQuality";

function setQuality(quality: NetworkQuality) {
  useNetworkQualityStore.getState().update({ quality });
}

beforeEach(() => {
  useNetworkQualityStore.getState().reset();
});

describe("ChatNetworkNotice (16/17)", () => {
  it.each(["good", "moderate", "unknown"] as const)("renders nothing visible for %s", (quality) => {
    setQuality(quality);
    render(<ChatNetworkNotice isStreaming={false} />);
    expect(screen.queryByTestId("network-notice")).not.toBeInTheDocument();
  });

  it("3/11. poor → slow-connection hint", () => {
    setQuality("poor");
    render(<ChatNetworkNotice isStreaming={false} />);
    expect(screen.getByText("Slow connection — your response may take longer.")).toBeInTheDocument();
  });

  it("very poor → stronger hint", () => {
    setQuality("very-poor");
    render(<ChatNetworkNotice isStreaming={false} />);
    expect(screen.getByText("Very slow connection — your response may take significantly longer.")).toBeInTheDocument();
  });

  it("12. offline → queue hint", () => {
    setQuality("offline");
    render(<ChatNetworkNotice isStreaming={false} />);
    expect(screen.getByText("You're offline — your message will be queued.")).toBeInTheDocument();
  });

  it("while streaming on a poor connection, says the response may take longer (never 'server down')", () => {
    setQuality("poor");
    render(<ChatNetworkNotice isStreaming />);
    expect(screen.getByText("Connection is unstable. The response may take longer.")).toBeInTheDocument();
  });

  it("is a polite live region", () => {
    setQuality("poor");
    const { container } = render(<ChatNetworkNotice isStreaming={false} />);
    expect(container.querySelector('[aria-live="polite"]')).not.toBeNull();
  });
});

describe("UploadNetworkNotice (18)", () => {
  it("10. poor → 'upload may take longer'", () => {
    setQuality("poor");
    render(<UploadNetworkNotice />);
    expect(screen.getByText("Slow connection — upload may take longer.")).toBeInTheDocument();
  });

  it("very poor → 'significantly longer'", () => {
    setQuality("very-poor");
    render(<UploadNetworkNotice />);
    expect(screen.getByText("Very slow connection — this upload may take significantly longer.")).toBeInTheDocument();
  });

  it("good → nothing", () => {
    setQuality("good");
    render(<UploadNetworkNotice />);
    expect(screen.queryByTestId("network-notice")).not.toBeInTheDocument();
  });
});
