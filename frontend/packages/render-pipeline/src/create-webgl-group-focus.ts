import {
  Color,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  MeshPhongMaterial,
  MeshStandardMaterial,
  type Material,
  type Scene,
  type WebGLRenderer,
} from "three";
import {
  GROUP_FOCUS_FOG_COLOR,
  GROUP_FOCUS_FOG_STRENGTH,
  GROUP_FOCUS_OUTSIDE_LAYER,
} from "./group-focus-layer";

export function createWebGlGroupFocus(renderer: WebGLRenderer, scene: Scene) {
  const render = renderer.render;
  const renderBufferDirect = renderer.renderBufferDirect;
  const variants = new Map<Material, { material: Material; version: number }>();
  const fogColor = { value: new Color(GROUP_FOCUS_FOG_COLOR) };
  const fogStrength = { value: GROUP_FOCUS_FOG_STRENGTH };
  let pass: "presentation" | "auxiliary" | undefined;
  let disposed = false;

  function variant(source: Material) {
    // These are the native mesh shaders used for GLB surfaces and primitives.
    if (!(
      source instanceof MeshBasicMaterial ||
      source instanceof MeshStandardMaterial ||
      source instanceof MeshLambertMaterial ||
      source instanceof MeshPhongMaterial
    ))
      return source;
    const existing = variants.get(source);
    if (existing) {
      existing.material.copy(source);
      if (existing.version !== source.version) {
        existing.version = source.version;
        existing.material.needsUpdate = true;
      }
      return existing.material;
    }
    const material = source.clone();
    material.onBeforeCompile = function (shader, gl) {
      source.onBeforeCompile.call(this, shader, gl);
      if (
        !shader.fragmentShader.includes(
          "#include <premultiplied_alpha_fragment>",
        )
      )
        return;
      // Mix in the draw's output color space, before Three premultiplies RGB.
      shader.uniforms.groupFocusFogColor = fogColor;
      shader.uniforms.groupFocusFogStrength = fogStrength;
      shader.fragmentShader = `uniform vec3 groupFocusFogColor;
uniform float groupFocusFogStrength;
${shader.fragmentShader.replace(
  "#include <premultiplied_alpha_fragment>",
  /* glsl */ `
        gl_FragColor.rgb = mix(gl_FragColor.rgb,
          linearToOutputTexel(vec4(groupFocusFogColor, 1.0)).rgb, groupFocusFogStrength);
        #include <premultiplied_alpha_fragment>
      `,
)}`;
    };
    material.customProgramCacheKey = () =>
      `${source.customProgramCacheKey()}|group-focus`;
    variants.set(source, { material, version: source.version });
    return material;
  }

  const renderScene: WebGLRenderer["render"] = (root, camera) => {
    const previous = pass;
    pass =
      previous === undefined &&
      root === scene &&
      renderer.getRenderTarget() === null
        ? "presentation"
        : "auxiliary";
    try {
      render.call(renderer, root, camera);
    } finally {
      pass = previous;
    }
  };

  // Three dispatches both its transmission prepass and the final scene draw
  // through renderBufferDirect. Check the target there, after native sorting
  // and object/material callbacks, without ever replacing a mesh's material.
  const draw: WebGLRenderer["renderBufferDirect"] = (
    camera,
    root,
    geometry,
    material,
    object,
    group,
  ) => {
    const fog =
      !disposed &&
      pass === "presentation" &&
      root === scene &&
      scene.overrideMaterial === null &&
      object instanceof Mesh &&
      object.layers.isEnabled(GROUP_FOCUS_OUTSIDE_LAYER) &&
      renderer.getRenderTarget() === null;
    renderBufferDirect.call(
      renderer,
      camera,
      root,
      geometry,
      fog ? variant(material) : material,
      object,
      group,
    );
  };

  renderer.render = renderScene;
  renderer.renderBufferDirect = draw;
  return {
    dispose() {
      disposed = true;
      if (renderer.render === renderScene) renderer.render = render;
      if (renderer.renderBufferDirect === draw)
        renderer.renderBufferDirect = renderBufferDirect;
      for (const { material } of variants.values()) material.dispose();
      variants.clear();
    },
  };
}
