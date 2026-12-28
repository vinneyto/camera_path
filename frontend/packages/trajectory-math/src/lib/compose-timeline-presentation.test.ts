import { expect, it } from "vitest";
import { composeTimelinePresentation } from "@camera-path/trajectory-math";

it("merges independently sampled presentation fields by saved typed target", () => {
  const model = { kind: "placement", id: "chair" } as const;
  const group = { kind: "group", id: "bench" } as const;
  const samples = [
    { target: model, property: "visible", value: false },
    { target: model, property: "opacityFactor", value: 0.4 },
    { target: model, property: "worldOffset", value: [0, 0.5, 0] },
    { target: group, property: "radialSpreadMetres", value: 0.75 },
    { target: group, property: "opacityFactor", value: 0.8 },
  ] as const;
  const frame = composeTimelinePresentation(samples);
  expect([...frame.placements]).toEqual([
    ["chair", { visible: false, opacityFactor: 0.4, worldOffset: [0, 0.5, 0] }],
  ]);
  expect([...frame.groups]).toEqual([
    ["bench", { radialSpreadMetres: 0.75, opacityFactor: 0.8 }],
  ]);
  const reversed = composeTimelinePresentation([...samples].reverse());
  expect([...reversed.placements]).toEqual([...frame.placements]);
  expect([...reversed.groups]).toEqual([...frame.groups]);
  expect(() => composeTimelinePresentation([samples[0], samples[0]])).toThrow(
    /duplicate/i,
  );
});
