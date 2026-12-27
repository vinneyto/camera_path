import { Matrix4, Vector3 } from "three";
import { expect, it } from "vitest";
import { mapGroupPresentationPoint } from "./map-group-presentation-point";
import { offsetWorldMatrix } from "./offset-world-matrix";

it("maps the same point on two placements without decomposing a sheared world matrix", () => {
  const parent = new Matrix4().set(
    0.8,
    0.4,
    0.1,
    2,
    0.3,
    1.2,
    0,
    3,
    0.2,
    0.1,
    0.6,
    -2,
    0,
    0,
    0,
    1,
  );
  const offsets = new Map([
    ["part-a", new Vector3(-2, 0.5, 0.75)],
    ["part-b", new Vector3(3, -0.5, -0.75)],
  ]);
  for (const [index, id] of ["part-a", "part-b"].entries()) {
    const world = parent
      .clone()
      .multiply(new Matrix4().makeTranslation(index, 2, 1));
    const local = new Vector3(0.25, 0.125, -0.375);
    const assembled = local.clone().applyMatrix4(world).toArray();
    const shown = local
      .clone()
      .applyMatrix4(offsetWorldMatrix(world, offsets.get(id)))
      .toArray();
    mapGroupPresentationPoint(assembled, offsets.get(id)).forEach((value, i) =>
      expect(value).toBeCloseTo(shown[i], 12),
    );
    mapGroupPresentationPoint(shown, offsets.get(id), "assembled").forEach(
      (value, i) => expect(value).toBeCloseTo(assembled[i], 12),
    );
    expect(mapGroupPresentationPoint(assembled, undefined)).toBe(assembled);
  }
});
