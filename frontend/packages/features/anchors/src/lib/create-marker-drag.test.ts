import { PerspectiveCamera, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import type { Vec3 } from "@camera-path/types/project";
import { createMarkerDrag } from "./create-marker-drag";

const canvas = { width: 800, height: 600, left: 20, top: 10 };
const base: Vec3 = [1, -0.5, 2];

function setup(roll = 0) {
  const camera = new PerspectiveCamera(55, 4 / 3, 0.1, 200);
  camera.position.set(6, 4, 10);
  camera.lookAt(0, 0, 0);
  camera.rotateZ(roll);
  camera.updateMatrixWorld();
  function screen(position: Vec3) {
    const p = new Vector3(...position).project(camera);
    return {
      x: canvas.left + ((p.x + 1) * canvas.width) / 2,
      y: canvas.top + ((1 - p.y) * canvas.height) / 2,
    };
  }
  return { camera, screen };
}

describe("projected marker conversion", () => {
  it("locks the raised marker to positive world Y even with a rolled camera and off-centre grab", () => {
    const { camera, screen } = setup(0.65);
    const initial = screen(base);
    const drag = createMarkerDrag(
      camera,
      canvas,
      { base, kind: "comment" },
      {
        x: initial.x + 9,
        y: initial.y + 4,
      },
    )!;
    const raised = screen([base[0], base[1] + 1.4, base[2]]);
    const preview = drag.sample({ x: raised.x + 9, y: raised.y + 4 });
    expect(preview?.icon).toBe("anchor");
    expect(preview?.position[0]).toBe(base[0]);
    expect(preview?.position[1]).toBeCloseTo(base[1] + 1.4);
    expect(preview?.position[2]).toBe(base[2]);
    expect(preview?.commit).toBe(true);
    expect(drag.sample(initial)?.commit).toBeFalsy();
    expect(
      drag.sample({ x: initial.x, y: initial.y + 60 })?.commit,
    ).toBeFalsy();
  });

  it("snaps a lowered anchor to the stored base and requires a downward gesture", () => {
    const { camera, screen } = setup();
    const raised = screen([base[0], base[1] + 2, base[2]]);
    const drag = createMarkerDrag(
      camera,
      canvas,
      { base, kind: "anchor", height: 2 },
      raised,
    )!;
    expect(drag.sample(raised)).toBeNull();
    expect(drag.sample(screen([base[0], base[1] + 1, base[2]]))?.icon).toBe(
      "anchor",
    );
    expect(drag.sample(screen(base))).toMatchObject({
      icon: "comment",
      position: base,
      lift: 0,
      commit: true,
    });
    expect(drag.sample({ x: 2000, y: 2000 })?.commit).toBeFalsy();
    const atBase = screen(base);
    expect(drag.sample({ x: atBase.x + 120, y: atBase.y })?.commit).toBeFalsy();
    // Below the snap zone, release still cancels but the clamped preview
    // stays circular until the pointer reverses above the base.
    expect(drag.sample({ x: atBase.x, y: atBase.y + 120 })).toMatchObject({
      icon: "comment",
      position: base,
      lift: 0,
      commit: false,
    });
    expect(drag.sample(screen(base))).toMatchObject({
      icon: "comment",
      lift: 0,
      commit: true,
    });
    expect(drag.sample(screen([base[0], base[1] + 1, base[2]]))).toMatchObject({
      icon: "anchor",
      lift: expect.any(Number),
      commit: false,
    });
    const offCenter = createMarkerDrag(
      camera,
      canvas,
      { base, kind: "anchor", height: 2 },
      { x: raised.x + 12, y: raised.y - 7 },
    )!;
    expect(
      offCenter.sample({ x: atBase.x + 12, y: atBase.y - 7 })?.commit,
    ).toBe(true);
    const flat = createMarkerDrag(
      camera,
      canvas,
      { base, kind: "anchor", height: 0, legacyPosition: base },
      atBase,
    )!;
    expect(flat.sample(atBase)).toBeNull();
    expect(flat.sample({ x: atBase.x + 9, y: atBase.y })?.commit).toBeFalsy();
    expect(flat.sample({ x: atBase.x, y: atBase.y - 9 })?.commit).toBeFalsy();
    expect(flat.sample({ x: atBase.x, y: atBase.y + 12 })).toMatchObject({
      commit: true,
      position: base,
    });
  });

  it("offsets the legacy glyph grab without shifting the stored base", () => {
    const { camera, screen } = setup();
    const normalGlyph = screen([base[0] + 2, base[1], base[2]]);
    const up = screen([base[0], base[1] + 2, base[2]]);
    const down = screen(base);
    const drag = createMarkerDrag(
      camera,
      canvas,
      {
        base,
        kind: "anchor",
        height: 2,
        legacyPosition: [base[0] + 2, base[1], base[2]],
      },
      normalGlyph,
    )!;
    expect(
      drag.sample({
        x: normalGlyph.x + down.x - up.x,
        y: normalGlyph.y + down.y - up.y,
      }),
    ).toMatchObject({ icon: "comment", position: base, commit: true });
    expect(drag.sample(down)).toMatchObject({
      icon: "comment",
      position: base,
      commit: true,
    });
  });
});
