import type { Material } from "three";

/** Borrowed material and renderer-specific coverage setup for a single mesh instance. */
export interface ViewportFadeMaterial {
  material: Material;
  apply(factor: number, transmissionPass: boolean): void;
}
