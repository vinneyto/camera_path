import { Euler, Quaternion, Vector3 } from "three";

const RADIANS_PER_PIXEL = 0.004;
const PITCH_LIMIT = Math.PI / 2 - 0.001;
const RETURN_MS = 200;

/** Local presentation state, not a second camera or clock owner. */
export class DesktopCameraLook {
  private readonly upFrame = new Quaternion();
  private readonly inverseUpFrame = new Quaternion();
  private readonly angles = new Euler(0, 0, 0, "YXZ");
  private readonly result = new Quaternion();
  private readonly from = new Quaternion();
  private mode: "authored" | "looking" | "returning" = "authored";
  private lastElapsed: number | null = null;
  private startedAt: number | null = null;

  setUp(up: Vector3) {
    this.upFrame.setFromUnitVectors(new Vector3(0, 1, 0), up.normalize());
    this.inverseUpFrame.copy(this.upFrame).invert();
  }

  reset() {
    this.mode = "authored";
    this.lastElapsed = null;
  }

  begin(elapsed: number, visible: Quaternion) {
    if (elapsed !== this.lastElapsed) return false;
    this.angles.setFromQuaternion(
      this.result.copy(this.inverseUpFrame).multiply(visible),
    );
    this.result.copy(visible);
    this.mode = "looking";
    return true;
  }

  move(dx: number, dy: number) {
    if (this.mode !== "looking") return;
    const { x, y, z } = this.angles;
    this.angles.set(
      Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, x - dy * RADIANS_PER_PIXEL)),
      y - dx * RADIANS_PER_PIXEL,
      z,
    );
    this.result.setFromEuler(this.angles).premultiply(this.upFrame);
  }

  returnToTimeline(visible: Quaternion) {
    // Ongoing accepted wheel input updates the destination, not the deadline.
    if (this.mode !== "looking") return;
    this.from.copy(visible);
    this.startedAt = null;
    this.mode = "returning";
  }

  sample(now: number, elapsed: number, authored: Quaternion) {
    if (this.mode === "looking" && elapsed !== this.lastElapsed)
      this.mode = "authored"; // A new clock sample without Play/accepted wheel (e.g. scrub).
    this.lastElapsed = elapsed;
    if (this.mode === "looking") return this.result;
    if (this.mode !== "returning") return null;

    // First composed frame preserves the visible orientation, even if the
    // authored position/time have already changed or a renderer stalls.
    this.startedAt ??= now;
    const t = Math.max(0, (now - this.startedAt) / RETURN_MS);
    if (t >= 1) {
      this.mode = "authored";
      return null;
    }
    return this.result.copy(this.from).slerp(authored, t * t * (3 - 2 * t));
  }
}
