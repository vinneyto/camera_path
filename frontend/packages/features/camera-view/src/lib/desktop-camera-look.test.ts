import { Euler, Quaternion, Vector3 } from "three";
import { expect, it } from "vitest";
import { DesktopCameraLook } from "./desktop-camera-look";

it("uses a moving shortest-path return target without changing the first frame", () => {
  const look = new DesktopCameraLook();
  const authored = new Quaternion();
  look.sample(0, 3, authored);
  expect(look.begin(3, authored)).toBe(true);
  look.move(70, 30);
  const visible = look.sample(1, 3, authored)!.clone();
  look.returnToTimeline(visible);

  const first = new Quaternion().setFromEuler(new Euler(0.2, 0.3, 0.1));
  expect(look.sample(26, 4, first)?.toArray()).toEqual(visible.toArray());
  const latest = new Quaternion().setFromEuler(new Euler(0.5, 0.1, -0.3));
  const oppositeSign = new Quaternion(
    ...(latest.toArray().map((n) => -n) as [number, number, number, number]),
  );
  // At a quarter of the duration the smoothstep weight is 0.15625.
  const middle = look.sample(76, 2, oppositeSign)!;
  expect(middle.angleTo(visible.clone().slerp(latest, 0.15625))).toBeLessThan(
    1e-6,
  );
  expect(look.sample(226, 1, latest)).toBeNull();
  expect(look.sample(280, 1, latest)).toBeNull();
});

it("clamps pitch in the authored up frame, retains roll, and reverses at the limit", () => {
  const look = new DesktopCameraLook();
  const zUp = new Vector3(0, 0, 1);
  const frame = new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), zUp);
  const view = (pitch: number) =>
    frame
      .clone()
      .multiply(
        new Quaternion().setFromEuler(new Euler(pitch, 0.3, 0.4, "YXZ")),
      );
  const authored = view(0.25);
  look.setUp(zUp);
  look.sample(0, 0, authored);
  expect(look.begin(0, authored)).toBe(true);
  look.move(0, -100000);
  const limit = Math.PI / 2 - 0.001;
  expect(look.sample(1, 0, authored)!.angleTo(view(limit))).toBeLessThan(1e-6);
  look.move(0, 10);
  expect(look.sample(2, 0, authored)!.angleTo(view(limit - 0.04))).toBeLessThan(
    1e-6,
  );
});

it("lets a fresh drag take over a partial return at the currently shown pose", () => {
  const look = new DesktopCameraLook();
  const authored = new Quaternion();
  look.sample(0, 3, authored);
  look.begin(3, authored);
  look.move(120, 0);
  look.returnToTimeline(look.sample(1, 3, authored)!.clone());
  look.sample(10, 4, authored);
  const halfway = look.sample(110, 4, authored)!.clone();
  expect(look.begin(4, halfway)).toBe(true);
  look.move(10, 0);
  const expected = halfway
    .clone()
    .multiply(new Quaternion().setFromEuler(new Euler(0, -0.04, 0)));
  expect(look.sample(500, 4, authored)!.angleTo(expected)).toBeLessThan(1e-6);
  expect(look.sample(501, 5, authored)).toBeNull(); // unrelated seek, not an accepted wheel
});
