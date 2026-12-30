import { SplatGenerator, type SparkRenderer } from "@sparkjsdev/spark";
import { Vector3, type Camera, type Matrix4, type Scene } from "three";
import type { NativeVisibilityGate } from "../../model/gaussian-rendering-backend";

type Accumulator = SparkRenderer["current"];
type TransformReceipt = {
  version: number;
  matrices: ReadonlyMap<SplatGenerator, Matrix4>;
};

/** Spark 2.2 stages asynchronously; only its display accumulator feeds the compositor. */
export function createSparkViewportVisibility(
  spark: SparkRenderer,
): NativeVisibilityGate {
  const autoUpdate = spark.autoUpdate;
  spark.autoUpdate = false;
  let active = true;
  let updating = false;
  let error: unknown;
  let retired = false;
  let exactTransforms = false;
  let attempted:
    { nodes: Set<SplatGenerator>; current: Accumulator } | undefined;
  const receipts = new WeakMap<Accumulator, TransformReceipt>();

  return {
    ready(
      scene: Scene,
      camera: Camera,
      requireCurrent: boolean,
      prepare: boolean,
      requireTransforms = false,
    ) {
      if (!active) return false;
      const wanted = new Set<SplatGenerator>();
      scene.traverseVisible((object) => {
        if (
          object instanceof SplatGenerator &&
          camera.layers.test(object.layers) &&
          object.numSplats > 0
        )
          wanted.add(object);
      });
      exactTransforms ||= requireTransforms && wanted.size > 0;
      const membershipMatches = (accumulator: Accumulator) =>
        accumulator.mapping.length === wanted.size &&
        accumulator.mapping.every(({ node }) => wanted.has(node));

      if (exactTransforms) {
        // Capture world matrices only after the viewport installed this sample.
        scene.updateMatrixWorld();
        const matrices = new Map(
          [...wanted].map((node) => [node, node.matrixWorld.clone()]),
        );
        const exact = (accumulator: Accumulator) => {
          if (!membershipMatches(accumulator)) return false;
          if (!wanted.size) return true;
          const receipt = receipts.get(accumulator);
          return (
            receipt?.version === accumulator.version &&
            [...matrices].every(
              ([node, matrix]) =>
                receipt.matrices.get(node)?.equals(matrix) === true,
            )
          );
        };
        const matches = () =>
          exact(spark.display) && (!requireCurrent || exact(spark.current));
        const staysInDisplayMembership = membershipMatches(spark.display);
        const viewChanged =
          matches() &&
          !spark.sorting &&
          !updating &&
          (camera
            .getWorldPosition(new Vector3())
            .distanceTo(spark.sortedCenter) > 1e-3 ||
            camera.getWorldDirection(new Vector3()).dot(spark.sortedDir) <
              0.999);
        if (error && !matches()) throw error;
        if (
          prepare &&
          ((!exact(spark.current) &&
            (!spark.sorting || staysInDisplayMembership)) ||
            (wanted.size > 0 && viewChanged))
        ) {
          camera.updateWorldMatrix(true, false);
          const previous = spark.current;
          // update() selects and generates the candidate synchronously. If
          // Spark skips it during a sort, current is unchanged and earns no receipt.
          const update = spark.update({ scene, camera });
          const candidate = spark.current;
          if (candidate !== previous && membershipMatches(candidate))
            receipts.set(candidate, { version: candidate.version, matrices });
          void update.catch((reason: unknown) => {
            if (active)
              error = reason ?? new Error("Spark transform update failed");
          });
        }
        return matches();
      }

      const matches = () =>
        membershipMatches(spark.display) &&
        (!requireCurrent || membershipMatches(spark.current));
      if (matches()) return true;
      if (error) throw error;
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
        const update = spark.update({ scene, camera });
        attempted = { nodes: wanted, current: spark.current };
        void update.then(
          () => {
            updating = false;
          },
          (reason: unknown) => {
            updating = false;
            if (active)
              error = reason ?? new Error("Spark visibility update failed");
          },
        );
      }
      return matches();
    },
    draw(draw) {
      // Untracked auto-updates could replace the exact display accumulator
      // between the readiness check and the paint.
      spark.autoUpdate = !exactTransforms && autoUpdate;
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
