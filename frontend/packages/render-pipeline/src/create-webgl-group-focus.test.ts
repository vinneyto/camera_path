import {
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  WebGLRenderTarget,
  type Material,
  type WebGLRenderer,
} from "three";
import { expect, it, vi } from "vitest";
import { createWebGlGroupFocus } from "./create-webgl-group-focus";
import { GROUP_FOCUS_OUTSIDE_LAYER } from "./group-focus-layer";

function mockRenderer() {
  const render = vi.fn<WebGLRenderer["render"]>();
  const draw = vi.fn<WebGLRenderer["renderBufferDirect"]>();
  const target = vi.fn<WebGLRenderer["getRenderTarget"]>(() => null);
  const renderer = {
    getRenderTarget: target,
    render,
    renderBufferDirect: draw,
  } as unknown as WebGLRenderer;
  return { renderer, render, draw, target };
}

function compile(material: Material, renderer: WebGLRenderer) {
  const shader = {
    uniforms: {},
    fragmentShader:
      "#include <colorspace_fragment>\n#include <premultiplied_alpha_fragment>",
  } as Parameters<Material["onBeforeCompile"]>[0];
  material.onBeforeCompile(shader, renderer);
  return shader;
}

it("selects isolated variants for presentation draws without leasing source materials", () => {
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  const source = new MeshStandardMaterial({
    transparent: true,
    opacity: 0.4,
    depthWrite: false,
    premultipliedAlpha: true,
  });
  const opaque = new MeshBasicMaterial();
  const original = [source, opaque];
  const geometry = new PlaneGeometry();
  const outside = new Mesh(geometry, original);
  const inside = new Mesh(geometry, source);
  scene.add(outside, inside);
  outside.layers.enable(GROUP_FOCUS_OUTSIDE_LAYER);
  const { renderer, render, draw, target } = mockRenderer();
  const focus = createWebGlGroupFocus(renderer, scene);
  const capture = new WebGLRenderTarget(1, 1);
  const group = { start: 0, count: 6, materialIndex: 0 };
  const drawOutside = (material: Material = source, materialIndex = 0) =>
    renderer.renderBufferDirect(camera, scene, geometry, material, outside, {
      ...group,
      materialIndex,
    });
  try {
    draw.mockImplementation((_camera, _scene, _geometry, material) => {
      expect(outside.material).toBe(original);
      expect(inside.material).toBe(source);
      if (material !== source && material !== opaque) {
        const { fragmentShader } = compile(material, renderer);
        expect(fragmentShader).toMatch(
          /colorspace_fragment[\s\S]+gl_FragColor\.rgb = mix[\s\S]+premultiplied_alpha_fragment/,
        );
        expect(fragmentShader).not.toContain("gl_FragColor.a");
      }
    });
    render.mockImplementationOnce(() => {
      target.mockReturnValue(capture);
      drawOutside(); // Three's nested transmission buffer draw.
      target.mockReturnValue(null);
      render.mockImplementationOnce(() => drawOutside());
      renderer.render(scene, camera); // a separate recursive render to screen
      renderer.renderBufferDirect(
        camera,
        scene,
        geometry,
        source,
        inside,
        group,
      );
      drawOutside();
      drawOutside(opaque, 1);
    });
    renderer.render(scene, camera);
    const materials = draw.mock.calls.map((args) => args[3]);
    expect(materials.slice(0, 3)).toEqual([source, source, source]);
    const [blendVariant, opaqueVariant] = materials.slice(3);
    expect(blendVariant).not.toBe(source);
    expect(blendVariant).toMatchObject({
      transparent: true,
      opacity: source.opacity,
      depthWrite: false,
      premultipliedAlpha: true,
    });
    expect(opaqueVariant).not.toBe(opaque);
    expect(opaqueVariant).toMatchObject({
      transparent: false,
      depthWrite: true,
    });
    expect(draw.mock.lastCall?.[5]).toMatchObject({ materialIndex: 1 });

    render.mockImplementation(() => drawOutside());
    draw.mockImplementationOnce(() => {
      throw new Error("draw failed");
    });
    expect(() => renderer.render(scene, camera)).toThrow("draw failed");
    expect(outside.material).toBe(original);
    expect(source.version).toBe(0);
    expect(outside.visible).toBe(true);
    drawOutside(); // direct draw after the failed render, no presentation scope
    expect(draw.mock.lastCall?.[3]).toBe(source);

    target.mockReturnValue(capture);
    draw.mockImplementationOnce(() => {
      throw new Error("capture failed");
    });
    expect(() => renderer.render(scene, camera)).toThrow("capture failed");
    expect(draw.mock.lastCall?.[3]).toBe(source);
    expect(outside.material).toBe(original);
    target.mockReturnValue(null);
    renderer.render(scene, camera);
    expect(draw.mock.lastCall?.[3]).toBe(blendVariant);
    const disposeBlend = vi.fn();
    const disposeOpaque = vi.fn();
    blendVariant.addEventListener("dispose", disposeBlend);
    opaqueVariant.addEventListener("dispose", disposeOpaque);
    focus.dispose();
    expect(disposeBlend).toHaveBeenCalledOnce();
    expect(disposeOpaque).toHaveBeenCalledOnce();
    renderer.render(scene, camera);
    expect(draw.mock.lastCall?.[3]).toBe(source);
  } finally {
    focus.dispose();
    expect(renderer.render).toBe(render);
    expect(renderer.renderBufferDirect).toBe(draw);
    geometry.dispose();
    capture.dispose();
    for (const material of original) material.dispose();
  }
});

it("keeps variants and fog uniforms separate across renderers sharing one source", () => {
  const scene = new Scene();
  const source = new MeshBasicMaterial();
  const onBeforeCompile = source.onBeforeCompile;
  const outside = new Mesh(new PlaneGeometry(), source);
  outside.layers.enable(GROUP_FOCUS_OUTSIDE_LAYER);
  scene.add(outside);
  const camera = new PerspectiveCamera();
  const a = mockRenderer();
  const b = mockRenderer();
  for (const { renderer, render } of [a, b]) {
    render.mockImplementation(() =>
      renderer.renderBufferDirect(
        camera,
        scene,
        outside.geometry,
        source,
        outside,
        {
          start: 0,
          count: 6,
          materialIndex: 0,
        },
      ),
    );
  }
  const focusA = createWebGlGroupFocus(a.renderer, scene);
  const focusB = createWebGlGroupFocus(b.renderer, scene);
  try {
    a.renderer.render(scene, camera);
    b.renderer.render(scene, camera);
    const variantA = a.draw.mock.lastCall![3];
    const variantB = b.draw.mock.lastCall![3];
    expect(variantA).not.toBe(source);
    expect(variantB).not.toBe(source);
    expect(variantA).not.toBe(variantB);
    const shaderA = compile(variantA, a.renderer);
    const shaderB = compile(variantB, b.renderer);
    expect(shaderA.uniforms.groupFocusFogColor).not.toBe(
      shaderB.uniforms.groupFocusFogColor,
    );
    expect(shaderA.uniforms.groupFocusFogStrength).not.toBe(
      shaderB.uniforms.groupFocusFogStrength,
    );
    focusA.dispose();
    a.renderer.render(scene, camera);
    b.renderer.render(scene, camera);
    expect(a.draw.mock.lastCall?.[3]).toBe(source);
    expect(b.draw.mock.lastCall?.[3]).toBe(variantB);
    expect(source.onBeforeCompile).toBe(onBeforeCompile);
    expect(source.version).toBe(0);
    expect(outside.material).toBe(source);
  } finally {
    focusA.dispose();
    focusB.dispose();
    outside.geometry.dispose();
    source.dispose();
  }
});
