import type { Vec3 } from "@camera-path/types/project";

export interface OrbitCameraPose {
  position: Vec3;
  target: Vec3;
  fov: number;
  zoom: number;
  near: number;
  far: number;
}

/** Internal port owned by the mounted camera-view feature, never exposed to JS. */
export interface OrbitCameraPort {
  get(): OrbitCameraPose;
  /** Authorize and take ownership immediately before applying the pose. */
  set(pose: OrbitCameraPose, authorize: () => void): void;
}

/** One viewport owns the port and remembers that manual positioning took precedence. */
export class ViewportOrbitCamera {
  private port: OrbitCameraPort | null = null;
  private manualPose = false;

  connect(port: OrbitCameraPort) {
    this.port = port;
    return () => {
      if (this.port === port) this.port = null;
    };
  }

  get current() {
    return this.port;
  }

  get manuallyPositioned() {
    return this.manualPose;
  }

  takeOwnership() {
    this.manualPose = true;
  }
}
