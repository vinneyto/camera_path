// @vitest-environment happy-dom
import { fireEvent, render } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { KeyframeTrackDescriptor } from "@camera-path/types/timeline-track";
import { graphLeft } from "@camera-path/ui-kit/timeline/graph-layout";
import { TimelineLane } from "@camera-path/ui-kit/timeline/timeline-lane";
import { TimelineStack } from "@camera-path/ui-kit/timeline/timeline-stack";

describe("TimelineStack", () => {
  it("renders any number of descriptors with one aligned playhead and independent tooltips", () => {
    const common = {
      height: 40,

      renderMarker: () => <span data-marker />,
      summary: "1 key",
    };
    const tracks: KeyframeTrackDescriptor[] = [
      {
        ...common,
        color: "red",
        emptyState: null,
        id: "first-lane",
        keyframes: [
          {
            ariaLabel: "First",
            id: "first",
            pathPosition: 0.25,
            tooltip: "First tooltip",
          },
        ],
        lineY: 20,
        title: "First lane",
      },
      {
        ...common,
        color: "blue",
        emptyState: null,
        id: "lane",
        keyframes: [
          {
            ariaLabel: "Second",
            id: "second",
            pathPosition: 0.75,
            tooltip: "Second tooltip",
          },
        ],
        lineY: 20,
        title: "Lane",
      },
      {
        ...common,
        color: "green",
        emptyState: "No events",
        id: "third-track",
        keyframes: [],
        lineY: 20,
        title: "Third descriptor-only track",
      },
    ];

    const markup = renderToStaticMarkup(
      <TimelineStack
        onScrub={() => undefined}
        pathPosition={0.5}
        tracks={tracks}
      />,
    );

    expect(markup.match(/data-timeline-playhead/g)).toHaveLength(1);
    expect(markup.match(/data-timeline-track=/g)).toHaveLength(3);
    expect(new Set(markup.match(/data-plot-left="[^"]+"/g))).toHaveLength(1);
    expect(markup).toContain("First tooltip");
    expect(markup).toContain("Second tooltip");
    expect(markup).toContain("Third descriptor-only track");
  });
});

vi.mock("@camera-path/feature-identity", () => ({
  EditorOnly: ({ children }: { children: React.ReactNode }) => children,
}));

it("keeps route coordinates and local selection outside the playback rails", () => {
  const scrub = vi.fn();
  const view = render(
    <TimelineStack pathPosition={0} onScrub={scrub}>
      <TimelineLane
        track={{
          id: "route-lane",
          title: "Route lane",
          color: "red",
          summary: "One key",
          emptyState: null,
          height: 24,
          lineY: 10,
          renderMarker: () => null,
          keyframes: [
            {
              id: "original",
              ariaLabel: "Original",
              pathPosition: 0.25,
              tooltip: "Original",
            },
          ],
        }}
      />
    </TimelineStack>,
  );
  const key = view.getByRole("button", { name: "Original" });
  expect(key.style.left).toBe(graphLeft(0.25));
  expect(key.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(key);
  expect(key.getAttribute("aria-pressed")).toBe("true");
  expect(scrub).not.toHaveBeenCalled();
  view.unmount();
});
