import {
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  type WebGLRenderer,
} from "three";
import { expect, it, vi } from "vitest";
import { createWebGlGroupFocus } from "./create-webgl-group-focus";
import { GROUP_FOCUS_OUTSIDE_LAYER } from "./group-focus-layer";

it("uses isolated draw variants for marked meshes, not the shared source or capture passes", () => {
  const scene = new Scene();
  const source = new MeshStandardMaterial({
    transparent: true,
    opacity: 0.4,
    depthWrite: false,
    premultipliedAlpha: true,
  });
  const geometry = new PlaneGeometry();
  const outside = new Mesh(geometry, [source, new MeshBasicMaterial()]);
  const inside = new Mesh(geometry, source);
  scene.add(outside, inside);
  outside.layers.enable(GROUP_FOCUS_OUTSIDE_LAYER);
  const original = outside.material;
  const draw = vi.fn(() => {
    expect(inside.material).toBe(source);
    expect(outside.material).not.toBe(original);
    const variant = outside.material[0];
    expect(variant).not.toBe(source);
    expect(variant).toMatchObject({
      transparent: true,
      opacity: source.opacity,
      depthWrite: false,
      premultipliedAlpha: true,
    });
    const shader = {
      uniforms: {},
      fragmentShader: "#include <premultiplied_alpha_fragment>",
    } as Parameters<typeof variant.onBeforeCompile>[0];
    variant.onBeforeCompile(shader, renderer);
    expect(shader.fragmentShader).toMatch(
      /gl_FragColor\.rgb = mix[\s\S]+premultiplied_alpha_fragment/,
    );
    expect(shader.fragmentShader).not.toContain("gl_FragColor.a");
    throw new Error("draw failed");
  });
  const renderTarget = vi.fn(() => null as object | null);
  const renderer = {
    getRenderTarget: renderTarget,
    render: draw,
  } as unknown as WebGLRenderer;
  const camera = new PerspectiveCamera();
  const focus = createWebGlGroupFocus(renderer, scene);
  try {
    expect(() => renderer.render(scene, camera)).toThrow("draw failed");
    expect(outside.material).toBe(original);
    expect(source.version).toBe(0);
    expect(outside.visible).toBe(true);
    renderTarget.mockReturnValueOnce({});
    draw.mockImplementationOnce(() => {
      expect(outside.material).toBe(original);
      throw new Error("capture failed");
    });
    expect(() => renderer.render(scene, camera)).toThrow("capture failed");
  } finally {
    focus.dispose();
    expect(renderer.render).toBe(draw);
    geometry.dispose();
    for (const material of original) material.dispose();
  }
});
