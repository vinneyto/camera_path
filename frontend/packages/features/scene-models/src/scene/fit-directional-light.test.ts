import { Vector3 } from "three";
import { expect, it } from "vitest";
import { fitDirectionalLight } from "./fit-directional-light";

it("keeps an off-origin project in the shadow volume without changing light direction", () => {
  const { center, position, radius } = fitDirectionalLight([-4, -2, 1], {
    min: [40, -8, 100],
    max: [52, 4, 108],
  });
  expect(center).toEqual([46, -2, 104]);
  const ray = new Vector3(...center).sub(new Vector3(...position));
  expect(ray.length()).toBeCloseTo(2 * radius);
  expect(ray.normalize().dot(new Vector3(-4, -2, 1).normalize())).toBeCloseTo(
    1,
  );
  expect(radius).toBeGreaterThan(new Vector3(6, 6, 4).length());
});

it("uses a finite origin-centered volume before geometry is available", () => {
  const { center, position, radius } = fitDirectionalLight([
    0,
    -Number.MIN_VALUE,
    0,
  ]);
  expect(center).toEqual([0, 0, 0]);
  expect(position).toEqual([0, radius * 2, 0]);
});
