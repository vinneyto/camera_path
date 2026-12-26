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
  const variants = new Map<Material, { material: Material; version: number }>();
  const fogColor = { value: new Color(GROUP_FOCUS_FOG_COLOR) };
  const fogStrength = { value: GROUP_FOCUS_FOG_STRENGTH };
  let rendering = false;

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

  // Use the ordinary draw's native depth, sort and blending. An independent
  // mask cannot encode fragments that blend without writing depth or respect
  // their relative ordering. Leave auxiliary scene/depth renders untouched.
  const draw: WebGLRenderer["render"] = (root, camera) => {
    if (root !== scene || rendering || renderer.getRenderTarget() !== null) {
      return render.call(renderer, root, camera);
    }
    const originals: [Mesh, Material | Material[]][] = [];
    rendering = true;
    try {
      scene.traverseVisible((object) => {
        if (
          !(object instanceof Mesh) ||
          !camera.layers.test(object.layers) ||
          !object.layers.isEnabled(GROUP_FOCUS_OUTSIDE_LAYER)
        )
          return;
        const source = object.material;
        const drawMaterial = Array.isArray(source)
          ? source.map(variant)
          : variant(source);
        if (drawMaterial === source) return;
        originals.push([object, source]);
        object.material = drawMaterial;
      });
      render.call(renderer, root, camera);
    } finally {
      for (const [object, material] of originals) object.material = material;
      rendering = false;
    }
  };
  renderer.render = draw;
  return {
    dispose() {
      if (renderer.render === draw) renderer.render = render;
      for (const { material } of variants.values()) material.dispose();
      variants.clear();
    },
  };
}
