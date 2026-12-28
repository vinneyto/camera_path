import { expect, it, vi } from "vitest";
import type {
  TimelineGroupTarget,
  TimelinePresentationSource,
} from "@camera-path/types/timeline-presentation";
import {
  createTimelineFrameRuntime,
  type TimelinePresentationEvaluators,
} from "@camera-path/trajectory-math";

interface FixtureSource extends TimelinePresentationSource {
  readonly intervals?: Readonly<{
    target: TimelineGroupTarget;
    start: number;
    end: number;
    offset: readonly [number, number, number];
  }>;
}

const target = { kind: "group", id: "assembly" } as const;
const offset: [number, number, number] = [0, -2, 0];
const before: FixtureSource = {
  revision: 12,
  tracks: [
    {
      target,
      property: "visible",
      enabled: true,
      keys: [{ id: "visibility", time_seconds: 2, value: false }],
    },
    {
      target: { kind: "placement", id: "disabled" },
      property: "visible",
      enabled: false,
      keys: [{ id: "inactive", time_seconds: 0, value: false }],
    },
    {
      target: { kind: "placement", id: "empty" },
      property: "visible",
      enabled: true,
      keys: [],
    },
  ],
  intervals: { target, start: 2, end: 4, offset },
};

// Controlled adapters, not implementations of the sibling effects. The source
// carries their own interval input independently of the keyed visibility input.
const evaluators = {
  visible: (source, seconds) =>
    source.tracks.flatMap((track) => {
      if (track.property !== "visible" || !track.enabled) return [];
      const key = track.keys[0];
      return key && seconds >= key.time_seconds
        ? [{ target: track.target, property: "visible", value: key.value }]
        : [];
    }),
  opacityFactor: ({ intervals }, seconds) => {
    if (!intervals || seconds < intervals.start || seconds > intervals.end)
      return undefined;
    return [
      {
        target: intervals.target,
        property: "opacityFactor",
        value: (seconds - intervals.start) / 2,
      },
    ];
  },
  worldOffset: ({ intervals }, seconds) => {
    if (!intervals || seconds < intervals.start || seconds >= intervals.end)
      return undefined;
    return [
      {
        target: intervals.target,
        property: "worldOffset",
        value: seconds === intervals.start ? intervals.offset : [0, -1, 0],
      },
    ];
  },
  radialSpreadMetres: ({ intervals }, seconds) =>
    intervals && [
      {
        target: intervals.target,
        property: "radialSpreadMetres",
        value: seconds >= 3 ? 3 : 0,
      },
    ],
} satisfies TimelinePresentationEvaluators<FixtureSource>;

it("uses installed per-property timing; no registration, disabled/empty input or absent sample contributes nothing", () => {
  const unconfigured = createTimelineFrameRuntime().prepare(before, 1);
  expect(unconfigured.groups.size, "no registered evaluator, no override").toBe(
    0,
  );
  const owner = createTimelineFrameRuntime<FixtureSource>(evaluators);
  const check = (seconds: number, values: object) => {
    const frame = owner.prepare(before, seconds);
    expect(frame.placements.size).toBe(0);
    expect(frame.groups.get(target.id)).toStrictEqual(values);
  };
  check(1, { radialSpreadMetres: 0 }); // Explicit assembled zero, no other property.
  check(2, {
    visible: false,
    opacityFactor: 0,
    worldOffset: offset,
    radialSpreadMetres: 0,
  });
  check(3, {
    visible: false,
    opacityFactor: 0.5,
    worldOffset: [0, -1, 0],
    radialSpreadMetres: 3,
  });
  check(4, { visible: false, opacityFactor: 1, radialSpreadMetres: 3 });
  check(5, { visible: false, radialSpreadMetres: 3 });
  check(2, {
    visible: false,
    opacityFactor: 0,
    worldOffset: offset,
    radialSpreadMetres: 0,
  });
  check(1, { radialSpreadMetres: 0 });
});

it("shares the exact immutable accepted frame with picking and rejects superseded or duplicate ownership", () => {
  const visible = vi.fn(evaluators.visible);
  const owner = createTimelineFrameRuntime<FixtureSource>({
    ...evaluators,
    visible,
  });
  const input = JSON.stringify(before);
  const first = owner.prepare(before, 2);
  expect(owner.prepare(before, 2)).toBe(first);
  expect(visible).toHaveBeenCalledExactlyOnceWith(before, 2);
  expect(owner.readPresented()).toBeUndefined();
  expect(owner.publishPresented(first)).toBe(true);
  expect(owner.readPresented()).toBe(first);
  expect(first).toMatchObject({ revision: 12, elapsedSeconds: 2 });
  const group = first.groups.get(target.id);
  expect(Object.isFrozen(first)).toBe(true);
  expect(Object.isFrozen(group)).toBe(true);
  expect(Object.isFrozen(group?.worldOffset)).toBe(true);
  expect(Reflect.get(first.groups, "set")).toBeUndefined();
  expect(group?.worldOffset).not.toBe(offset);
  first.groups.forEach((_value, _id, map) => expect(map).toBe(first.groups));

  const pendingSameRevision = owner.prepare({ revision: 12, tracks: [] }, 2);
  expect(pendingSameRevision.groups.size).toBe(0);
  expect(owner.readPresented()).toBe(first); // A blocked draw cannot change hits.
  const newer = owner.prepare({ ...before, revision: 13 }, 3);
  expect(newer.revision).toBe(13);
  expect(owner.publishPresented(pendingSameRevision)).toBe(false);
  expect(owner.readPresented()).toBe(first);
  expect(() =>
    owner.prepare(
      { ...before, tracks: [...before.tracks, ...before.tracks] },
      3,
    ),
  ).toThrow("Duplicate timeline property visible on group assembly");
  expect(owner.publishPresented(newer)).toBe(false);
  expect(owner.readPresented()).toBe(first);
  const backward = owner.prepare(before, 2);
  expect(backward.groups.get(target.id)).toStrictEqual(group);
  expect(owner.publishPresented(backward)).toBe(true);
  expect(owner.readPresented()).toBe(backward);
  expect(JSON.stringify(before)).toBe(input);
});
