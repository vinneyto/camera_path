import { SplatGenerator, type SparkRenderer } from "@sparkjsdev/spark";
import { PerspectiveCamera, Scene, Vector3 } from "three";
import { expect, it, vi } from "vitest";
import { createSparkViewportVisibility } from "./create-spark-viewport-visibility";

it("admits only the display accumulator generated from the visible splats at the requested transform", () => {
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  const node = new SplatGenerator({ numSplats: 1 });
  scene.add(node);
  const previous = { version: 1, mapping: [] as { node: SplatGenerator }[] };
  const generated = { version: 2, mapping: [{ node }] };
  const spark = {
    autoUpdate: true,
    sorting: true,
    current: previous,
    display: previous,
    sortedCenter: new Vector3(),
    sortedDir: new Vector3(0, 0, -1),
    update: vi.fn(async () => {}),
  };
  const gate = createSparkViewportVisibility(spark as unknown as SparkRenderer);
  node.position.x = 1;
  expect(gate.ready(scene, camera, true, true, true)).toBe(false);
  expect(spark.update).not.toHaveBeenCalled();

  spark.sorting = false;
  // A skipped update still has no receipt.
  expect(gate.ready(scene, camera, true, true, true)).toBe(false);
  expect(spark.update).toHaveBeenCalledOnce();
  spark.update.mockImplementationOnce(async () => {
    spark.current = generated;
  });
  expect(gate.ready(scene, camera, true, true, true)).toBe(false);
  spark.display = generated;
  expect(gate.ready(scene, camera, true, false, true)).toBe(true);

  node.position.x = 2;
  expect(gate.ready(scene, camera, true, false, true)).toBe(false);
  gate.dispose();
});
