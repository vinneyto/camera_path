import { Vector3 } from "three";
import { expect, it } from "vitest";
import { Trajectory } from "./trajectory";
import { legacyFixture } from "./project-timeline-legacy-fixture";

it("samples absolute distances deterministically and supports caller-owned buffers", () => {
  const curve = new Trajectory(legacyFixture);
  const middle = curve.sampleDistance(curve.length * 0.5);
  const retained = middle.position.clone();
  const working = { position: new Vector3(), tangent: new Vector3() };
  expect(curve.sampleProgress(1, working)).toBe(working);
  expect(curve.sampleProgress(0, working)).toBe(working);
  expect(curve.sampleProgress(0.5, working)).toBe(working);
  expect(working.position).toEqual(middle.position);
  expect(working.tangent).toEqual(middle.tangent);
  curve.sampleProgress(0, working);
  expect(middle.position).toEqual(retained);
});
