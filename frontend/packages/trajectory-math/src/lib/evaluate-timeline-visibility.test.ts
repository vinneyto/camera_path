import { expect, it } from "vitest";
import type { TimelinePresentationSource } from "@camera-path/types/timeline-presentation";
import {
  createTimelineFrameRuntime,
  type TimelinePresentationEvaluators,
} from "./create-timeline-frame-runtime";
import { evaluateTimelineVisibility } from "./evaluate-timeline-visibility";
import { isTimelineTargetVisible } from "./is-timeline-target-visible";
import type { TimelineVisibilityTrack } from "./sample-visibility-track";

const placement = { kind: "placement", id: "assembly" } as const;
const group = { kind: "group", id: "assembly" } as const;
const visibility = {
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

const evaluators = {
  visible: evaluateTimelineVisibility,
} satisfies TimelinePresentationEvaluators<TimelinePresentationSource>;

it("steps at the exact displayed seconds and restores absence on backward seek", () => {
  const source: TimelinePresentationSource = {
    revision: 12,
    tracks: [visibility],
  };
  const runtime = createTimelineFrameRuntime(evaluators);

  for (const [seconds, expected] of [
    [1.249999, undefined],
    [1.25, { visible: false }],
    [1.250001, { visible: false }],
    [2.499999, { visible: false }],
    [2.5, { visible: true }],
    [2.500001, { visible: true }],
    [10, { visible: true }],
    [1.25, { visible: false }],
    [1.249999, undefined],
  ] as const) {
    const frame = runtime.prepare(source, seconds);
    expect(frame).toMatchObject({ revision: 12, elapsedSeconds: seconds });
    expect(frame.placements.get(placement.id)).toStrictEqual(expected);
    expect(frame.placements.has(placement.id)).toBe(expected !== undefined);
    expect(frame.groups.size).toBe(0);
  }
});

it("uses only the current displayed source, including replacements at the same revision", () => {
  const before: TimelinePresentationSource = {
    revision: 12,
    tracks: [visibility],
  };
  const after: TimelinePresentationSource = {
    revision: 12,
    tracks: [{ ...visibility, target: group }],
  };
  const disabled: TimelinePresentationSource = {
    revision: 13,
    tracks: [
      { ...visibility, enabled: false },
      { ...visibility, target: group, keys: [] },
      {
        target: placement,
        property: "opacityFactor",
        enabled: true,
        keys: [{ id: "dim", time_seconds: 0, value: 0.4 }],
      },
    ],
  };
  const deleted: TimelinePresentationSource = { revision: 14, tracks: [] };
  const runtime = createTimelineFrameRuntime(evaluators);
  const seconds = 1.25;

  const beforeFrame = runtime.prepare(before, seconds);
  expect(beforeFrame.placements.get(placement.id)).toStrictEqual({
    visible: false,
  });
  expect(runtime.publishPresented(beforeFrame)).toBe(true);
  const afterFrame = runtime.prepare(after, seconds);
  expect(afterFrame.revision).toBe(beforeFrame.revision);
  expect(runtime.readPresented()).toBe(beforeFrame);
  expect(afterFrame.groups.get(group.id)).toStrictEqual({ visible: false });
  expect(afterFrame.placements.has(placement.id)).toBe(false);
  expect(isTimelineTargetVisible(afterFrame, placement, true, [])).toBe(true);
  expect(runtime.publishPresented(afterFrame)).toBe(true);
  expect(runtime.readPresented()).toBe(afterFrame);

  for (const [active, source] of [
    [before, disabled],
    [after, deleted],
  ] as const) {
    const activeFrame = runtime.prepare(active, seconds);
    expect(runtime.publishPresented(activeFrame)).toBe(true);
    const frame = runtime.prepare(source, seconds);
    expect(frame.revision).toBe(source.revision);
    expect(frame.placements.size).toBe(0);
    expect(frame.groups.size).toBe(0);
    expect(isTimelineTargetVisible(frame, placement, true, [])).toBe(true);
    expect(isTimelineTargetVisible(frame, placement, false, [])).toBe(false);
  }
  expect(runtime.prepare(before, seconds).placements.get(placement.id)).toEqual(
    {
      visible: false,
    },
  );
});

it("reopens only the ancestor gate, preserving independent child and sibling-property values", () => {
  const hiddenChild = { kind: "placement", id: "hidden-child" } as const;
  const subgroup = { kind: "group", id: "subgroup" } as const;
  const ancestors = [
    { id: subgroup.id, visible: true },
    { id: group.id, visible: true },
  ];
  const source: TimelinePresentationSource = {
    revision: 20,
    tracks: [
      { ...visibility, target: group },
      { ...visibility, keys: [{ ...visibility.keys[0], value: true }] },
      { ...visibility, target: hiddenChild, keys: [visibility.keys[0]] },
    ],
  };
  const runtime = createTimelineFrameRuntime<TimelinePresentationSource>({
    ...evaluators,
    opacityFactor: () => [
      { target: placement, property: "opacityFactor", value: 0.4 },
    ],
    worldOffset: () => [
      { target: placement, property: "worldOffset", value: [1, 2, 3] },
    ],
    radialSpreadMetres: () => [
      { target: group, property: "radialSpreadMetres", value: 0.75 },
    ],
  });

  const closed = runtime.prepare(source, 1.25);
  const reopened = runtime.prepare(source, 2.5);
  const backward = runtime.prepare(source, 1.25);
  for (const frame of [closed, backward]) {
    expect(frame.groups.get(group.id)).toStrictEqual({
      visible: false,
      radialSpreadMetres: 0.75,
    });
    expect(frame.placements.get(placement.id)).toStrictEqual({
      visible: true,
      opacityFactor: 0.4,
      worldOffset: [1, 2, 3],
    });
    expect(isTimelineTargetVisible(frame, placement, true, ancestors)).toBe(
      false,
    );
    expect(
      isTimelineTargetVisible(frame, subgroup, true, ancestors.slice(1)),
    ).toBe(false);
  }
  expect(reopened.groups.get(group.id)).toStrictEqual({
    visible: true,
    radialSpreadMetres: 0.75,
  });
  expect(reopened.placements.get(placement.id)).toStrictEqual({
    visible: true,
    opacityFactor: 0.4,
    worldOffset: [1, 2, 3],
  });
  expect(isTimelineTargetVisible(reopened, placement, true, ancestors)).toBe(
    true,
  );
  expect(isTimelineTargetVisible(reopened, placement, false, ancestors)).toBe(
    false,
  );
  expect(isTimelineTargetVisible(reopened, hiddenChild, true, ancestors)).toBe(
    false,
  );
  expect(
    isTimelineTargetVisible(reopened, placement, true, [
      ancestors[0],
      { id: group.id, visible: false },
    ]),
  ).toBe(false);
});
