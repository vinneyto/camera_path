// @vitest-environment happy-dom
import { fireEvent, render } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import type { KeyframeTrackDescriptor } from "@camera-path/types/timeline-track";
import { KeyLaneTrack } from "./key-lane-track";

it("keeps nearby playback keys on the rail and keeps the focused button after reflow", () => {
  const track: KeyframeTrackDescriptor = {
    id: "lens",
    title: "Lens",
    color: "red",
    summary: "Lens keys",
    emptyState: null,
    height: 24,
    lineY: 12,
    renderMarker: () => null,
    keyframes: [
      { id: "later", pathPosition: 0.8, ariaLabel: "Later", tooltip: "8 s" },
      { id: "first", pathPosition: 0.2, ariaLabel: "First", tooltip: "2 s" },
    ],
  };
  const onKey = vi.fn();
  const seek = { className: "", width: 400, onKey };
  const view = render(<KeyLaneTrack track={track} seek={seek} />);
  const first = view.getByRole("button", { name: "First" });
  const later = view.getByRole("button", { name: "Later" });
  const laterX = later.style.left;
  const rail = first.parentElement;
  first.focus();
  expect(first.style.left).toBe("20%");

  const keyframes = [
    ...track.keyframes,
    { id: "next", pathPosition: 0.205, ariaLabel: "Next", tooltip: "2.05 s" },
  ];
  view.rerender(<KeyLaneTrack track={{ ...track, keyframes }} seek={seek} />);
  const next = view.getByRole("button", { name: "Next" });
  expect(document.activeElement).toBe(first);
  expect(view.getAllByRole("button")).toEqual([first, next, later]);
  expect([first.style.top, next.style.top, later.style.top]).toEqual([
    "12px",
    "12px",
    "12px",
  ]);
  expect(rail?.style.height).toBe("24px");
  expect(parseFloat(first.style.left)).toBeLessThan(20);
  expect(parseFloat(next.style.left)).toBeGreaterThan(20.5);
  expect(later.style.left).toBe(laterX);
  expect(onKey).not.toHaveBeenCalled();

  view.rerender(
    <KeyLaneTrack
      track={{ ...track, keyframes }}
      seek={{ ...seek, width: 90 }}
    />,
  );
  expect(document.activeElement).toBe(first);
  expect(view.getByRole("button", { name: "Next" })).toBe(next);
  fireEvent.click(first);
  fireEvent.click(next);
  expect(onKey.mock.calls).toEqual([["first"], ["next"]]);
  expect(keyframes.map(({ pathPosition }) => pathPosition)).toEqual([
    0.8, 0.2, 0.205,
  ]);
  view.unmount();
});
