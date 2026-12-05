import * as React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const recheckMock = vi.fn(async () => {});

vi.mock("@/lib/networkMonitor", () => ({
  recheckNetwork: () => recheckMock(),
}));

import { NetworkStatusIndicator } from "@/components/network/NetworkStatusIndicator";
import { useNetworkQualityStore, type NetworkQualitySnapshot } from "@/store/networkQualityStore";

function setNetwork(patch: Partial<NetworkQualitySnapshot>) {
  act(() => {
    useNetworkQualityStore.getState().update(patch);
  });
}

beforeEach(() => {
  recheckMock.mockClear();
  useNetworkQualityStore.getState().reset();
});

describe("NetworkStatusIndicator — accessible labels for every state (never color-only)", () => {
  it.each([
    ["good", "Network status: Good connection"],
    ["moderate", "Network status: Moderate connection"],
    ["poor", "Network status: Slow connection"],
    ["very-poor", "Network status: Very slow connection"],
    ["offline", "Network status: Offline"],
    ["unknown", "Network status: Connection quality unavailable"],
  ] as const)("%s → %s", (quality, label) => {
    useNetworkQualityStore.getState().update({ quality });
    render(<NetworkStatusIndicator />);
    const trigger = screen.getByRole("button", { name: label });
    expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });
});

describe("NetworkStatusIndicator — details popover", () => {
  it("shows estimated speed (labelled as an estimate), latency, and last checked", async () => {
    useNetworkQualityStore.getState().update({
      quality: "good",
      downlink: 8.2,
      downlinkSource: "estimated",
      estimatedDownlink: 8.2,
      latency: 82,
      lastChecked: Date.now(),
    });
    const user = userEvent.setup();
    render(<NetworkStatusIndicator />);

    await user.click(screen.getByRole("button", { name: "Network status: Good connection" }));

    const dialog = screen.getByRole("dialog", { name: "Network status" });
    expect(dialog).toHaveTextContent("Estimated speed");
    expect(dialog).not.toHaveTextContent("Measured speed");
    expect(dialog).toHaveTextContent("8.2 Mbps");
    expect(dialog).toHaveTextContent("82 ms");
    expect(dialog).toHaveTextContent("Last checked");
    expect(dialog).toHaveTextContent("not a measured speed");
    expect(screen.getByRole("button", { name: "Network status: Good connection" })).toHaveAttribute(
      "aria-expanded",
      "true"
    );
  });

  it("labels a real measurement as 'Measured speed'", async () => {
    useNetworkQualityStore.getState().update({
      quality: "very-poor",
      downlink: 0.7,
      downlinkSource: "measured",
      measuredDownlink: 0.7,
      latency: 920,
      veryPoorReason: "measured-bandwidth",
    });
    const user = userEvent.setup();
    render(<NetworkStatusIndicator />);
    await user.click(screen.getByRole("button", { name: /Very slow connection/ }));

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Measured speed");
    expect(dialog).toHaveTextContent("0.7 Mbps");
    expect(dialog).toHaveTextContent("920 ms");
    expect(dialog).toHaveTextContent("below 1 Mbps");
  });

  it("never shows a speed when none is available", async () => {
    useNetworkQualityStore.getState().update({ quality: "unknown" });
    const user = userEvent.setup();
    render(<NetworkStatusIndicator />);
    await user.click(screen.getByRole("button", { name: /Connection quality unavailable/ }));
    expect(screen.getByRole("dialog")).not.toHaveTextContent("Mbps");
  });

  it("offline shows the queue message and no check button", async () => {
    useNetworkQualityStore.getState().update({ quality: "offline", isOnline: false });
    const user = userEvent.setup();
    render(<NetworkStatusIndicator />);
    await user.click(screen.getByRole("button", { name: "Network status: Offline" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("You're currently offline");
    expect(dialog).toHaveTextContent("queued");
    expect(screen.queryByRole("button", { name: "Check connection" })).not.toBeInTheDocument();
  });

  it("13. 'Check connection' runs a recheck and shows the checking state", async () => {
    useNetworkQualityStore.getState().update({ quality: "moderate", latency: 300 });
    const user = userEvent.setup();
    render(<NetworkStatusIndicator />);
    await user.click(screen.getByRole("button", { name: /Moderate connection/ }));
    await user.click(screen.getByRole("button", { name: "Check connection" }));
    expect(recheckMock).toHaveBeenCalledTimes(1);

    setNetwork({ isChecking: true });
    expect(screen.getByRole("button", { name: "Checking connection…" })).toBeDisabled();
  });

  it("closes on Escape and returns focus to the trigger (keyboard support)", async () => {
    useNetworkQualityStore.getState().update({ quality: "good" });
    const user = userEvent.setup();
    render(<NetworkStatusIndicator />);
    const trigger = screen.getByRole("button", { name: "Network status: Good connection" });

    trigger.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("closes on an outside click", async () => {
    useNetworkQualityStore.getState().update({ quality: "good" });
    const user = userEvent.setup();
    render(
      <div>
        <NetworkStatusIndicator />
        <button type="button">Elsewhere</button>
      </div>
    );
    await user.click(screen.getByRole("button", { name: "Network status: Good connection" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Elsewhere" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("NetworkStatusIndicator — panel placement (integration UI fix)", () => {
  function Host() {
    // Mirrors workspace-dashboard-shell.tsx: an empty slot under the header.
    const [host, setHost] = React.useState<HTMLDivElement | null>(null);
    return (
      <div>
        <header>
          <NetworkStatusIndicator panelHost={host} />
        </header>
        <div ref={setHost} data-testid="panel-slot" />
        <p>Ask your AI tutor</p>
      </div>
    );
  }

  it("opens inline inside the provided slot (in flow, not fixed) with an opaque surface", async () => {
    useNetworkQualityStore.getState().update({ quality: "good", latency: 14, lastChecked: Date.now() });
    const user = userEvent.setup();
    render(<Host />);
    await user.click(screen.getByRole("button", { name: "Network status: Good connection" }));

    const dialog = screen.getByRole("dialog", { name: "Network status" });
    expect(screen.getByTestId("panel-slot")).toContainElement(dialog);
    expect(dialog.className).not.toMatch(/\bfixed\b/);
    expect(dialog.className).toMatch(/\bbg-popover\b/);
    expect(dialog.className).not.toMatch(/glass-panel/);
    expect(dialog.getAttribute("style")).toBeNull();
    expect(dialog).toHaveTextContent("14 ms");
  });

  it("inline panel still closes on Escape and returns focus to the trigger", async () => {
    useNetworkQualityStore.getState().update({ quality: "good" });
    const user = userEvent.setup();
    render(<Host />);
    const trigger = screen.getByRole("button", { name: "Network status: Good connection" });
    trigger.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("without a slot it floats (fixed) on an opaque surface, bounded to the viewport height", async () => {
    useNetworkQualityStore.getState().update({ quality: "good" });
    const user = userEvent.setup();
    render(<NetworkStatusIndicator />);
    await user.click(screen.getByRole("button", { name: "Network status: Good connection" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.className).toMatch(/\bfixed\b/);
    expect(dialog.className).toMatch(/\bbg-popover\b/);
    expect(dialog.className).not.toMatch(/glass-panel/);
    expect(dialog.style.maxHeight).toMatch(/^\d+px$/);
  });
});

describe("NetworkStatusIndicator — inline panel interactions (fix 2)", () => {
  function Host({ onOther }: { onOther: () => void }) {
    const [host, setHost] = React.useState<HTMLDivElement | null>(null);
    return (
      <div>
        <header>
          <NetworkStatusIndicator panelHost={host} labelVisibility="container" />
        </header>
        <div ref={setHost} />
        <button type="button" onClick={onOther}>
          Show conversation history
        </button>
      </div>
    );
  }

  it("a press alone does not collapse the inline panel; the click closes it AND reaches the control below", async () => {
    useNetworkQualityStore.getState().update({ quality: "good" });
    const onOther = vi.fn();
    const user = userEvent.setup();
    render(<Host onOther={onOther} />);
    await user.click(screen.getByRole("button", { name: "Network status: Good connection" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    const other = screen.getByRole("button", { name: "Show conversation history" });
    fireEvent.pointerDown(other);
    // Still open: collapsing on pointerdown shifted the layout under the pointer and lost the click.
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    await user.click(other);
    expect(onOther).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("clicks inside the inline panel keep it open", async () => {
    useNetworkQualityStore.getState().update({ quality: "good" });
    const user = userEvent.setup();
    render(<Host onOther={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Network status: Good connection" }));
    await user.click(screen.getByRole("button", { name: "Check connection" }));
    expect(recheckMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("fix 3: focus moving to an outside control on press does not collapse the panel before the click", async () => {
    useNetworkQualityStore.getState().update({ quality: "good" });
    const onOther = vi.fn();
    const user = userEvent.setup();
    render(<Host onOther={onOther} />);
    await user.click(screen.getByRole("button", { name: "Network status: Good connection" }));
    await waitFor(() => expect(screen.getByRole("dialog")).toHaveFocus());

    // Real browser order: pointerdown → focus moves (blur) → click.
    const other = screen.getByRole("button", { name: "Show conversation history" });
    fireEvent.pointerDown(other);
    act(() => other.focus());
    // Fix 2 closed here (via onBlur), shifting the layout so the click missed.
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    fireEvent.click(other);
    expect(onOther).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("fix 3: tabbing out of the inline panel (no pointer) still closes it", async () => {
    useNetworkQualityStore.getState().update({ quality: "good" });
    const user = userEvent.setup();
    render(<Host onOther={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Network status: Good connection" }));
    await waitFor(() => expect(screen.getByRole("dialog")).toHaveFocus());
    await user.tab();
    expect(screen.getByRole("button", { name: "Check connection" })).toHaveFocus();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.tab(); // leaves the panel
    expect(screen.getByRole("button", { name: "Show conversation history" })).toHaveFocus();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("labelVisibility='container' sizes the label from the card header, 'viewport' keeps sm:", () => {
    useNetworkQualityStore.getState().update({ quality: "good" });
    const { unmount } = render(<Host onOther={vi.fn()} />);
    const containerLabel = screen.getByText("Good connection", { selector: "span" });
    expect(containerLabel.className).toMatch(/@sm:inline/);
    expect(containerLabel.className).not.toMatch(/(^|\s)sm:inline/);
    unmount();
    render(<NetworkStatusIndicator />);
    const viewportLabel = screen.getByText("Good connection", { selector: "span" });
    expect(viewportLabel.className).toMatch(/(^|\s)sm:inline/);
  });
});
