import {
  ACESFilmicToneMapping,
  MeshStandardMaterial,
  RenderTarget,
} from "three";
import { vec4 } from "three/tsl";
import type { Node } from "three/webgpu";
import { expect, it } from "vitest";

import { createSceneToneMappingContext } from "./create-scene-tone-mapping-context";

it("only maps opted-in material color written to its own scene pass", () => {
  const sceneTarget = new RenderTarget();
  const shadowTarget = new RenderTarget();
  const material = new MeshStandardMaterial();
  const color = vec4(2, 1, 0.5, 0.75);
  const { getOutput } = createSceneToneMappingContext(
    ACESFilmicToneMapping,
    sceneTarget,
  ).value as {
    getOutput: (
      output: Node<"vec4">,
      builder: {
        material: MeshStandardMaterial;
        renderer: { getRenderTarget: () => RenderTarget | null };
      },
    ) => Node<"vec4">;
  };
  const forTarget = (target: RenderTarget | null) =>
    getOutput(color, { material, renderer: { getRenderTarget: () => target } });

  try {
    expect(forTarget(shadowTarget)).toBe(color);
    expect(forTarget(null)).toBe(color);
    expect(JSON.stringify(forTarget(sceneTarget).toJSON())).toContain(
      '"type":"ToneMappingNode"',
    );

    material.premultipliedAlpha = true;
    expect(JSON.stringify(forTarget(sceneTarget).toJSON())).toContain(
      '"type":"RenderOutputNode"',
    );

    material.toneMapped = false;
    expect(forTarget(sceneTarget)).toBe(color);
  } finally {
    material.dispose();
    sceneTarget.dispose();
    shadowTarget.dispose();
  }
});
