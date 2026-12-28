import type { CameraOrientation } from "@camera-path/types/project";
import { Quaternion, Vector3 } from "three";

const yawAxis = new Vector3(0, 1, 0);
const pitchAxis = new Vector3(1, 0, 0);
const rollAxis = new Vector3(0, 0, -1);

/** Apply the legacy local-axis order without regrouping quaternion products. */
export function applyCameraOrientation(
  base: Quaternion,
  orientation: CameraOrientation,
) {
  const local = new Quaternion();
  return base
    .multiply(
      local.setFromAxisAngle(yawAxis, (orientation.yaw_deg * Math.PI) / 180),
    )
    .multiply(
      local.setFromAxisAngle(
        pitchAxis,
        (orientation.pitch_deg * Math.PI) / 180,
      ),
    )
    .multiply(
      local.setFromAxisAngle(rollAxis, (orientation.roll_deg * Math.PI) / 180),
    );
}
