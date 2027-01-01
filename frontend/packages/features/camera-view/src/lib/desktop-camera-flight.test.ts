import { Quaternion, Vector3 } from "three";
import { expect, it } from "vitest";
import { DesktopCameraFlight } from "./desktop-camera-flight";

it("normalizes diagonal input and releases each direction independently", () => {
  const flight = new DesktopCameraFlight();
  const origin = new Vector3(1, 2, 3);
  const heading = new Quaternion().setFromAxisAngle(
    new Vector3(0, 1, 0),
    Math.PI / 2,
  );
  flight.press("s", origin, 0);
  flight.press("d", origin, 0);
  const diagonal = flight.sample(100, heading, origin).position.clone();
  expect(diagonal.distanceTo(origin)).toBeCloseTo(0.2);
  expect(
    diagonal.distanceTo(
      origin
        .clone()
        .add(
          new Vector3(1, 0, 1)
            .normalize()
            .applyQuaternion(heading)
            .multiplyScalar(0.2),
        ),
    ),
  ).toBeLessThan(1e-9);
  flight.release("s");
  const strafe = flight.sample(200, heading, origin).position.clone();
  expect(
    strafe.distanceTo(
      diagonal.clone().add(new Vector3(0.2, 0, 0).applyQuaternion(heading)),
    ),
  ).toBeLessThan(1e-9);
  flight.clearKeys();
  expect(flight.sample(10000, heading, origin).position).toEqual(strafe);
  flight.reset();
  expect(flight.isActive()).toBe(false);
});
