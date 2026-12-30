import {
  FramebufferTexture,
  LinearFilter,
  NoBlending,
  ShaderMaterial,
  UniformsUtils,
  Vector2,
  type WebGLRenderer,
} from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { FXAAShader } from "three/addons/shaders/FXAAShader.js";

export function createWebGlFxaa(renderer: WebGLRenderer) {
  const uniforms = UniformsUtils.clone(FXAAShader.uniforms);
  const material = new ShaderMaterial({
    ...FXAAShader,
    // Use coverage in the edge detector while the shader samples the
    // original premultiplied RGBA at the resulting subpixel coordinates.
    fragmentShader: FXAAShader.fragmentShader.replace(
      "return dot( Sample( tex2D, uv ).rgb, vec3( 0.3, 0.59, 0.11 ) );",
      "vec4 color = Sample( tex2D, uv ); return 0.5 * (dot(color.rgb, vec3(0.3, 0.59, 0.11)) + color.a);",
    ),
    uniforms,
    blending: NoBlending,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const quad = new FullScreenQuad(material);
  const size = new Vector2();
  let color: FramebufferTexture | undefined;

  return {
    apply() {
      if (renderer.getRenderTarget() !== null) return;
      renderer.getDrawingBufferSize(size);
      if (!size.x || !size.y) return;
      if (color?.image.width !== size.x || color.image.height !== size.y) {
        color?.dispose();
        color = new FramebufferTexture(size.x, size.y);
        color.minFilter = color.magFilter = LinearFilter;
        uniforms.tDiffuse.value = color;
        uniforms.resolution.value.set(1 / size.x, 1 / size.y);
      }
      // Read the final display-encoded framebuffer. Materials keep their
      // regular tone mapping and Spark still submits the scene only once.
      renderer.copyFramebufferToTexture(color);
      const autoClear = renderer.autoClear;
      renderer.autoClear = false;
      try {
        quad.render(renderer);
      } finally {
        renderer.autoClear = autoClear;
      }
    },
    dispose() {
      color?.dispose();
      material.dispose();
      quad.dispose();
    },
  };
}
