import { expect, it, vi } from "vitest";
import type {
  TimelinePresentationSource,
  TimelinePresentedFrame,
} from "@camera-path/types/timeline-presentation";
import { createTimelineFrameRuntime } from "@camera-path/trajectory-math";

it("adopts one immutable render sample for picking; disabled and absent properties contribute nothing", () => {
  const runtime = createTimelineFrameRuntime();
  const target = { kind: "group", id: "assembly" } as const;
  const authoredOffset: [number, number, number] = [0, -2, 0];
  const before = {
    revision: 12,
    tracks: [
      {
        target,
        property: "visible",
        enabled: true,
        keys: [{ id: "visibility", time_seconds: 2, value: false }],
      },
      {
        target,
        property: "worldOffset",
        enabled: true,
        keys: [{ id: "offset", time_seconds: 2, value: authoredOffset }],
      },
      {
        target,
        property: "radialSpreadMetres",
        enabled: true,
        keys: [
          {
            id: "start",
            time_seconds: 0,
            value: 0,
            interpolation_to_next: "linear",
          },
          { id: "end", time_seconds: 4, value: 6 },
        ],
      },
      {
        target,
        property: "opacityFactor",
        enabled: false,
        keys: [{ id: "inactive", time_seconds: 2, value: 0 }],
      },
      {
        target: { kind: "placement", id: "empty" },
        property: "visible",
        enabled: true,
        keys: [],
      },
    ],
  } satisfies TimelinePresentationSource;
  const after = {
    revision: before.revision,
    tracks: [],
  } satisfies TimelinePresentationSource;
  const scene = Object.freeze({
    position: Object.freeze([1, 2, 3]),
    material: Object.freeze({ opacity: 0.8 }),
  });
  const save = vi.fn();
  const render = vi.fn<(frame: TimelinePresentedFrame) => void>();
  const pick = vi.fn<(frame: TimelinePresentedFrame | undefined) => void>();
  const input = JSON.stringify(before);

  const first = runtime.prepare(before, 2);
  expect(runtime.prepare(before, 2)).toBe(first);
  expect(runtime.readPresented()).toBeUndefined();
  render(first);
  expect(runtime.publishPresented(first)).toBe(true);
  pick(runtime.readPresented());
  expect(pick.mock.lastCall?.[0]).toBe(render.mock.lastCall?.[0]);
  expect(first).toMatchObject({ revision: 12, elapsedSeconds: 2 });
  const group = first.groups.get("assembly");
  expect(group).toStrictEqual({
    visible: false,
    worldOffset: [0, -2, 0],
    radialSpreadMetres: 3,
  });
  expect(first.placements.size).toBe(0);
  expect(Object.isFrozen(first)).toBe(true);
  expect(Object.isFrozen(group)).toBe(true);
  expect(Object.isFrozen(group?.worldOffset)).toBe(true);
  expect(Reflect.get(first.groups, "set")).toBeUndefined();
  expect(group?.worldOffset).not.toBe(authoredOffset);
  first.groups.forEach((_value, _id, map) => expect(map).toBe(first.groups));

  const pendingSameRevision = runtime.prepare(after, 2);
  expect(pendingSameRevision.groups.size).toBe(0);
  expect(runtime.readPresented()).toBe(first); // a blocked draw cannot change hits
  const newer = runtime.prepare({ ...before, revision: 13 }, 3);
  expect(newer.revision).toBe(13);
  expect(newer.groups.get("assembly")?.radialSpreadMetres).toBe(4.5);
  expect(runtime.publishPresented(pendingSameRevision)).toBe(false);
  expect(runtime.readPresented()).toBe(first);
  const backward = runtime.prepare(before, 2);
  expect(backward.groups.get("assembly")).toEqual(group);
  render(backward);
  expect(runtime.publishPresented(backward)).toBe(true);
  expect(runtime.readPresented()).toBe(render.mock.lastCall?.[0]);
  expect(JSON.stringify(before)).toBe(input);
  expect(scene).toEqual({ position: [1, 2, 3], material: { opacity: 0.8 } });
  expect(save).not.toHaveBeenCalled();
});
