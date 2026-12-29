import { SplatGenerator, type SparkRenderer } from "@sparkjsdev/spark";
import type { Camera, Scene } from "three";
import type { NativeVisibilityGate } from "../../model/gaussian-rendering-backend";

/** Spark 2.2: update stages membership; only display.mapping feeds the compositor. */
export function createSparkViewportVisibility(
  spark: SparkRenderer,
): NativeVisibilityGate {
  const autoUpdate = spark.autoUpdate;
  spark.autoUpdate = false;
  let active = true;
  let updating = false;
  let error: unknown;
  let retired = false;
  let attempted:
    { nodes: Set<SplatGenerator>; current: typeof spark.current } | undefined;
  return {
    ready(
      scene: Scene,
      camera: Camera,
      requireCurrent: boolean,
      prepare: boolean,
    ) {
      if (!active) return false;
      // Match the exact mounted native generators, not application IDs or counts.
      const wanted = new Set<SplatGenerator>();
      scene.traverseVisible((object) => {
        if (
          object instanceof SplatGenerator &&
          camera.layers.test(object.layers) &&
          object.numSplats > 0
        )
          wanted.add(object);
      });
      const membershipMatches = (
        mapping: SparkRenderer["display"]["mapping"],
      ) =>
        mapping.length === wanted.size &&
        mapping.every(({ node }) => wanted.has(node));
      const matches = () =>
        membershipMatches(spark.display.mapping) &&
        (!requireCurrent || membershipMatches(spark.current.mapping));
      if (matches()) return true;
      if (error) throw error;
      // Even after the caller's deadline expires we may observe a ready map.
      // Retry an authored exit when progress changes the native accumulator, not per RAF.
      if (
        prepare &&
        !spark.sorting &&
        !updating &&
        (!attempted ||
          attempted.current !== spark.current ||
          attempted.nodes.size !== wanted.size ||
          [...wanted].some((node) => !attempted?.nodes.has(node)))
      ) {
        updating = true;
        scene.updateMatrixWorld();
        camera.updateWorldMatrix(true, false);
        // update() collects generators synchronously. Its Promise (and onDirty)
        // is not a readiness receipt, and must never publish an old candidate.
        const update = spark.update({ scene, camera });
        attempted = { nodes: wanted, current: spark.current };
        void update.then(
          () => {
            updating = false;
          },
          (reason: unknown) => {
            if (active)
              error = reason ?? new Error("Spark visibility update failed");
            updating = false;
          },
        );
      }
      return matches();
    },
    draw(draw) {
      // Allow ordinary per-view sorting only inside the admitted native draw.
      // The visible graph is unchanged for the duration of this synchronous call.
      spark.autoUpdate = autoUpdate;
      try {
        draw();
      } finally {
        if (active) spark.autoUpdate = retired ? autoUpdate : false;
      }
    },
    drawWithoutGaussians(draw) {
      const visible = spark.visible;
      spark.visible = false;
      retired = true;
      spark.autoUpdate = autoUpdate;
      try {
        draw();
      } finally {
        spark.visible = visible;
      }
    },
    dispose() {
      active = false;
      spark.autoUpdate = autoUpdate;
    },
  };
}
