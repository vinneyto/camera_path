// @vitest-environment happy-dom
import { withViewportTimelineVisibilityDependents } from "@camera-path/scene-runtime/viewport/with-viewport-timeline-visibility-dependents";
import type { ScenePresentation } from "@camera-path/store/editor-store";
import type { SceneObject } from "@camera-path/types/api";
import { createRoot, extend } from "@react-three/fiber";
import { act } from "react";
import {
  PerspectiveCamera,
  PointLight,
  Scene,
  type Light,
  type WebGLRenderer,
} from "three";
// Three does not declare this internal render-list class in @types/three.
// @ts-expect-error Used here to exercise the actual renderer list instead of emulating it.
import RenderList from "three/src/renderers/common/RenderList.js";
import Lighting from "three/src/renderers/common/Lighting.js";
import Renderer from "three/src/renderers/common/Renderer.js";
import { expect, it, vi } from "vitest";
import { SceneLightsContent } from "./scene-lights-content";

const services: {
  surfaceBounds: object;
  timelineVisibility?: object;
  reviewAfter?: ScenePresentation;
} = { surfaceBounds: {} };
vi.mock("@camera-path/scene-runtime/viewport/scene-services-provider", () => ({
  useSceneServices: () => services,
}));

function object(
  id: string,
  parent_id: string | null,
  {
    group,
    visible = true,
    shadow = false,
  }: { group?: true; visible?: boolean; shadow?: boolean } = {},
): SceneObject {
  return Object.freeze<SceneObject>({
    id,
    name: id,
    project_id: "project",
    parent_id,
    download_url: null,
    format: null,
    library_asset_id: null,
    library_asset_file_id: null,
    sort_order: 0,
    group,
    visible,
    position: [1, 0, 0],
    quaternion: [0, 0, 0, 1],
    scale: [1, 1, 1],
    light: group
      ? undefined
      : {
          type: "point",
          color: "#ffffff",
          intensity: 30,
          cast_shadow: shadow,
        },
  });
}

function makeRegroupFixture() {
  const saved = Object.freeze([
    object("A", "outer", { shadow: true }),
    object("B", "outer"),
    object("own-off", "outer", { visible: false }),
    object("root-light", null),
    object("outer", null, { group: true }),
    object("reused", null, { group: true }),
    object("retired", null, { group: true }),
  ]);
  function regroup(groupId: string, objects: readonly SceneObject[] = saved) {
    return [
      ...objects
        .filter(({ id }) => id !== "reused" && id !== "retired")
        .map((entry) =>
          entry.parent_id === "outer"
            ? { ...entry, parent_id: groupId }
            : entry,
        ),
      object(groupId, "outer", { group: true }),
    ];
  }
  const draft: ScenePresentation = {
    objects: regroup("draft-subgroup"),
    draftPlacements: new Map([["draft-subgroup", "preview"]]),
  };
  return { saved, regroup, draft };
}

function lightList(scene: Scene, camera: PerspectiveCamera) {
  const list = new RenderList(new Lighting(), scene, camera) as {
    begin: () => void;
    finish: () => void;
    lightsArray: Light[];
  };
  const renderer = Renderer.prototype as unknown as {
    _projectObject: (
      scene: Scene,
      camera: PerspectiveCamera,
      order: number,
      target: typeof list,
    ) => void;
  };
  return () => {
    list.begin();
    renderer._projectObject(scene, camera, 0, list);
    list.finish();
    return list.lightsArray.map(({ name, castShadow }) => [name, castShadow]);
  };
}

const rootOnly = [["root-light", false]];

async function withMountedLights(
  test: (fixture: {
    scene: Scene;
    camera: PerspectiveCamera;
    collect: ReturnType<typeof lightList>;
    mount: (
      objects: readonly SceneObject[],
      presentation?: ScenePresentation,
    ) => Promise<void>;
  }) => Promise<void>,
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  extend({ PointLight });
  const canvas = document.createElement("canvas");
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  const root = createRoot(canvas);
  await root.configure({
    scene,
    camera,
    frameloop: "never",
    size: { width: 100, height: 100, top: 0, left: 0 },
    gl: {
      render: vi.fn(),
      setSize: vi.fn(),
      setPixelRatio: vi.fn(),
      domElement: canvas,
    } as unknown as WebGLRenderer,
  });
  services.timelineVisibility = {};
  async function mount(
    objects: readonly SceneObject[],
    presentation?: ScenePresentation,
  ) {
    services.reviewAfter = presentation;
    await act(async () => {
      root.render(<SceneLightsContent objects={objects} />);
    });
  }
  try {
    await test({ scene, camera, collect: lightList(scene, camera), mount });
  } finally {
    await act(async () => root.unmount());
    services.reviewAfter = undefined;
    services.timelineVisibility = undefined;
    vi.unstubAllGlobals();
  }
}

it("gates flattened, nested point lights before Three collects its lights and restores authored state", async () => {
  const objects = Object.freeze([
    object("nested-light", "inner", { shadow: true }),
    object("off", "inner", { visible: false }),
    object("outer-light", "outer"),
    object("root-light", null),
    object("hidden-parent-light", "hidden-leaf-parent", { shadow: true }),
    object("hidden-parent-off", "hidden-leaf-parent", { visible: false }),
    object("hidden-leaf-parent", "hidden-parent", { group: true }),
    object("hidden-parent", "outer", { group: true, visible: false }),
    object("inner", "outer", { group: true }),
    object("outer", null, { group: true }),
  ]);
  await withMountedLights(async ({ scene, collect, mount }) => {
    await mount(objects);
    const nested = scene.getObjectByName("nested-light");
    if (!(nested instanceof PointLight)) throw new Error("Missing point light");
    expect(nested.parent).toBe(scene);
    const all = [["nested-light", true], ["outer-light", false], ...rootOnly];
    const revealed = [...all, ["hidden-parent-light", true]];
    const hideOuter = new Map([
      ["nested-light", false],
      ["outer-light", false],
      ["root-light", false],
    ]);
    const hideInner = new Map([["nested-light", false]]);
    const show = new Map([
      ["hidden-parent-light", true],
      ["off", true],
      ["hidden-parent-off", true],
    ]);
    const draw = (
      visibility: ReadonlyMap<string, boolean> | undefined,
      expected: (string | boolean)[][],
    ) =>
      withViewportTimelineVisibilityDependents(scene, visibility, () => {
        expect(collect()).toEqual(expected);
      });
    draw(undefined, all);
    draw(new Map(), all);
    draw(show, revealed);
    const inheritedHidden = scene.getObjectByName("hidden-parent-light");
    expect(inheritedHidden?.visible).toBe(false);
    expect(collect()).toEqual(all);
    draw(hideOuter, rootOnly);
    expect(nested.visible).toBe(true);
    draw(hideInner, all.slice(1));
    expect(() =>
      withViewportTimelineVisibilityDependents(scene, show, () => {
        expect(collect()).toEqual(revealed);
        throw new Error("draw failed");
      }),
    ).toThrow("draw failed");
    expect(nested.visible).toBe(true);
    expect(nested.castShadow).toBe(true);
    expect(nested.intensity).toBe(30);
    expect(inheritedHidden?.visible).toBe(false);
    draw(undefined, all);
    nested.visible = false;
    draw(hideOuter, rootOnly);
    draw(show, revealed.slice(1));
    expect(nested.visible).toBe(false);

    nested.visible = true;
    await mount(
      objects.map((entry) =>
        entry.id === "nested-light" ? { ...entry, parent_id: null } : entry,
      ),
    );
    expect(scene.getObjectByName("nested-light")).toBe(nested);
    draw(hideOuter, [all[0], all[2]]);

    services.timelineVisibility = undefined;
    await mount(objects);
    expect(scene.getObjectByName("hidden-parent-light")).toBeUndefined();
    draw(show, all);
  });
});

it("uses the displayed light entries even through a draft regroup", async () => {
  const { saved, draft } = makeRegroupFixture();
  await withMountedLights(async ({ scene, collect, mount }) => {
    const all = [["A", true], ["B", false], ...rootOnly];
    await mount(saved);
    const a = scene.getObjectByName("A");
    if (!(a instanceof PointLight)) throw new Error("Missing authored light");
    expect(a.parent).toBe(scene);
    expect(collect()).toEqual(all);

    await mount(draft.objects, draft);
    expect(scene.getObjectByName("A")).toBe(a);
    // These are effective light values, not the eligibility or sample of either group.
    const hidden = new Map([
      ["A", false],
      ["B", false],
      ["outer", true],
      ["draft-subgroup", true],
    ]);
    withViewportTimelineVisibilityDependents(scene, hidden, () => {
      expect(collect()).toEqual(rootOnly);
    });
    expect(collect()).toEqual(all);

    const authoredHidden = draft.objects.map((entry) =>
      entry.id === "outer" ? { ...entry, visible: false } : entry,
    );
    await mount(authoredHidden, { ...draft, objects: authoredHidden });
    expect(scene.getObjectByName("A")).toBe(a);
    expect(a.visible).toBe(false);
    withViewportTimelineVisibilityDependents(
      scene,
      new Map([
        ["A", true],
        ["B", true],
        ["own-off", true],
      ]),
      () => expect(collect()).toEqual(all),
    );
    expect(collect()).toEqual(rootOnly);
    expect(scene.getObjectByName("own-off")).toBeUndefined();

    services.timelineVisibility = undefined;
    await mount(authoredHidden);
    expect(scene.getObjectByName("A")).toBeUndefined();
    expect(collect()).toEqual(rootOnly);
  });
});
