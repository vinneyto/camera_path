import { Quaternion, Vector3 } from "three";

const SPEED = 2;
const RETURN_MS = 350;
type FlightKey = "w" | "a" | "s" | "d";

/** A transient presentation offset; never modifies the route or playhead. */
export class DesktopCameraFlight {
  private mode: "idle" | "flying" | "returning" = "idle";
  private keys = new Set<FlightKey>();
  private position = new Vector3();
  private direction = new Vector3();
  private fromPosition = new Vector3();
  private fromOrientation = new Quaternion();
  private orientation = new Quaternion();
  private lastTime = 0;
  private returnTime: number | null = null;

  isActive() {
    return this.mode !== "idle";
  }

  isReturning() {
    return this.mode === "returning";
  }

  press(key: FlightKey, visible: Vector3, now: number) {
    if (this.isReturning()) return;
    if (!this.isActive()) {
      this.mode = "flying";
      this.position.copy(visible);
      this.lastTime = now;
    }
    this.keys.add(key);
  }

  release(key: string) {
    this.keys.delete(key as FlightKey);
  }

  clearKeys() {
    this.keys.clear();
  }

  reset() {
    this.clearKeys();
    this.mode = "idle";
  }

  hold(position: Vector3, now: number) {
    this.clearKeys();
    this.position.copy(position);
    this.lastTime = now;
    this.mode = "flying";
  }

  beginReturn(position: Vector3, orientation: Quaternion) {
    if (!this.isActive()) return false;
    if (this.isReturning()) return true;
    this.clearKeys();
    this.fromPosition.copy(position);
    this.fromOrientation.copy(orientation);
    this.returnTime = null;
    this.mode = "returning";
    return true;
  }

  sample(now: number, orientation: Quaternion, authoredPosition: Vector3) {
    if (this.isReturning()) {
      this.returnTime ??= now;
      const t = Math.min(1, Math.max(0, (now - this.returnTime) / RETURN_MS));
      const ease = t * t * (3 - 2 * t);
      if (t === 1) {
        this.position.copy(authoredPosition);
        this.orientation.copy(orientation);
      } else {
        this.position.copy(this.fromPosition).lerp(authoredPosition, ease);
        this.orientation.copy(this.fromOrientation).slerp(orientation, ease);
      }
      return {
        position: this.position,
        orientation: this.orientation,
        complete: t === 1,
      };
    }
    const dt = Math.min(100, Math.max(0, now - this.lastTime)) / 1000;
    this.lastTime = now;
    this.direction
      .set(
        Number(this.keys.has("d")) - Number(this.keys.has("a")),
        0,
        Number(this.keys.has("s")) - Number(this.keys.has("w")),
      )
      .normalize()
      .applyQuaternion(orientation)
      .multiplyScalar(SPEED * dt);
    this.position.add(this.direction);
    return { position: this.position, orientation, complete: false };
  }
}
