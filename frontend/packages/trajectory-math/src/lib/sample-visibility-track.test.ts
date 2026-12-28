import { expect, it } from "vitest";
import { composeTimelinePresentation } from "./compose-timeline-presentation";
import { isTimelineTargetVisible } from "./is-timeline-target-visible";
import {
  sampleVisibilityTrack,
  type TimelineVisibilityTrack,
} from "./sample-visibility-track";

const placement = { kind: "placement", id: "chair" } as const;
const group = { kind: "group", id: "chair" } as const;
const placementTrack = {
  target: placement,
  property: "visible",
  enabled: true,
  keys: [
    {
      id: "hide",
      time_seconds: 1.25,
      value: false,
      interpolation_to_next: "linear",
    },
    { id: "show", time_seconds: 2.5, value: true },
  ],
} as const satisfies TimelineVisibilityTrack;

it("steps at exact key seconds and samples backward seeks without history", () => {
  const hidden = { target: placement, property: "visible", value: false };
  const shown = { target: placement, property: "visible", value: true };

  expect(sampleVisibilityTrack(placementTrack, 1.249999)).toBeUndefined();
  expect(sampleVisibilityTrack(placementTrack, 1.25)).toEqual(hidden);
  expect(sampleVisibilityTrack(placementTrack, 1.250001)).toEqual(hidden);
  expect(sampleVisibilityTrack(placementTrack, 2.499999)).toEqual(hidden);
  expect(sampleVisibilityTrack(placementTrack, 2.5)).toEqual(shown);
  expect(sampleVisibilityTrack(placementTrack, 2.500001)).toEqual(shown);
  expect(sampleVisibilityTrack(placementTrack, 10)).toEqual(shown);
  expect(sampleVisibilityTrack(placementTrack, 1.25)).toEqual(hidden);
  expect(sampleVisibilityTrack(placementTrack, 0)).toBeUndefined();
});

it("contributes nothing for disabled or empty tracks", () => {
  expect(
    sampleVisibilityTrack({ ...placementTrack, enabled: false }, 1.25),
  ).toBeUndefined();
  expect(
    sampleVisibilityTrack({ ...placementTrack, keys: [] }, 10),
  ).toBeUndefined();
});

it("samples group and placement channels separately even if their IDs match", () => {
  const groupSample = sampleVisibilityTrack(
    { ...placementTrack, target: group },
    1.25,
  );
  expect(groupSample).toEqual({
    target: group,
    property: "visible",
    value: false,
  });
  const frame = composeTimelinePresentation([groupSample!]);

  expect(isTimelineTargetVisible(frame, group, true, [])).toBe(false);
  expect(isTimelineTargetVisible(frame, placement, true, [])).toBe(true);
});

it("applies ancestor gates without reopening saved-hidden or independently keyed children", () => {
  const keyedChild = { kind: "placement", id: "keyed-child" } as const;
  const subgroup = { kind: "group", id: "subgroup" } as const;
  const ancestors = [
    { id: subgroup.id, visible: true },
    { id: group.id, visible: true },
  ];
  const groupTrack = { ...placementTrack, target: group };
  const visibleChildTrack = {
    ...placementTrack,
    keys: [{ ...placementTrack.keys[0], value: true }],
  };
  const keyedChildTrack = {
    ...placementTrack,
    target: keyedChild,
    keys: [placementTrack.keys[0]],
  };
  const frameAt = (seconds: number) =>
    composeTimelinePresentation(
      [groupTrack, visibleChildTrack, keyedChildTrack]
        .map((track) => sampleVisibilityTrack(track, seconds))
        .filter((sample) => sample !== undefined),
    );
  const closed = frameAt(1.25);
  const reopened = frameAt(2.5);

  expect(
    isTimelineTargetVisible(closed, subgroup, true, ancestors.slice(1)),
  ).toBe(false);
  expect(isTimelineTargetVisible(closed, placement, true, ancestors)).toBe(
    false,
  );
  expect(isTimelineTargetVisible(reopened, placement, true, ancestors)).toBe(
    true,
  );
  expect(isTimelineTargetVisible(reopened, placement, false, ancestors)).toBe(
    false,
  );
  expect(isTimelineTargetVisible(reopened, keyedChild, true, ancestors)).toBe(
    false,
  );
  expect(
    isTimelineTargetVisible(reopened, placement, true, [
      ancestors[0],
      { id: group.id, visible: false },
    ]),
  ).toBe(false);
});

it("does not reset opacity, world displacement, or radial spread when a gate changes", () => {
  const effects = [
    { target: placement, property: "opacityFactor", value: 0.4 },
    { target: placement, property: "worldOffset", value: [1, 2, 3] },
    { target: group, property: "radialSpreadMetres", value: 0.75 },
  ] as const;

  for (const [seconds, visible] of [
    [0, undefined],
    [1.25, false],
    [2.5, true],
  ] as const) {
    const sample = sampleVisibilityTrack(placementTrack, seconds);
    const frame = composeTimelinePresentation(
      sample ? [...effects, sample] : effects,
    );
    expect(frame.placements.get(placement.id)).toEqual({
      opacityFactor: 0.4,
      worldOffset: [1, 2, 3],
      ...(visible === undefined ? {} : { visible }),
    });
    expect(frame.groups.get(group.id)).toEqual({ radialSpreadMetres: 0.75 });
    expect(isTimelineTargetVisible(frame, placement, true, [])).toBe(
      visible !== false,
    );
    expect(isTimelineTargetVisible(frame, placement, false, [])).toBe(false);
  }
});
