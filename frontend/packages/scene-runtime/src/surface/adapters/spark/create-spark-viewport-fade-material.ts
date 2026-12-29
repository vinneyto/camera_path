import {
  AddEquation,
  CustomBlending,
  NormalBlending,
  OneFactor,
  OneMinusSrcAlphaFactor,
  SrcAlphaFactor,
  type Material,
} from "three";
import type { ViewportFadeMaterial } from "../../model/viewport-fade-material";

export function createSparkViewportFadeMaterial(
  authored: Material,
): ViewportFadeMaterial {
  const material = authored.clone();
  const alpha = { value: 1 };
  material.onBeforeCompile = function (shader, renderer) {
    authored.onBeforeCompile.call(this, shader, renderer);
    shader.uniforms.viewportFadeAlpha = alpha;
    // GLTF OPAQUE ignores texture alpha. MASK evaluates its authored cutoff
    // first; surviving pixels have full coverage before the viewport fade.
    shader.fragmentShader =
      "uniform float viewportFadeAlpha;\n" +
      shader.fragmentShader.replace(
        "#include <opaque_fragment>",
        "diffuseColor.a = viewportFadeAlpha;\n#include <opaque_fragment>",
      );
  };
  material.customProgramCacheKey = () =>
    `viewport-fade:${authored.customProgramCacheKey()}`;

  return {
    material,
    apply(factor, transmissionPass) {
      alpha.value = factor;
      material.copy(authored);
      material.depthWrite = false;
      material.transparent = !transmissionPass;
      material.premultipliedAlpha = false;
      // Three's refraction prepass only draws its opaque list. Explicit
      // blending keeps this originally opaque surface in that list while
      // still weighting its color by the fade instead of drawing a solid.
      material.blending = transmissionPass ? CustomBlending : NormalBlending;
      if (transmissionPass) {
        material.blendEquation = AddEquation;
        material.blendSrc = SrcAlphaFactor;
        material.blendDst = OneMinusSrcAlphaFactor;
        material.blendSrcAlpha = OneFactor;
        material.blendDstAlpha = OneMinusSrcAlphaFactor;
      }
    },
  };
}
