// @vitest-environment happy-dom
import { downloadSceneFile } from "@camera-path/scene-runtime/surface/model/download-scene-file";
import { SceneModelSourceCache } from "@camera-path/scene-runtime/surface/model/scene-model-source-cache";
import { SceneSurfaceProvider } from "@camera-path/scene-runtime/surface/ui/scene-surface-provider";
import {
  createEditorStore,
  EditorStoreProvider,
  createUserSettingsStore,
  UserSettingsStoreProvider,
} from "@camera-path/store";
import type { SceneObject } from "@camera-path/types/api";
import { createRoot, events, extend } from "@react-three/fiber";
import { act } from "react";
import {
  BoxGeometry,
  Group,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  Quaternion,
  Scene,
  ShaderMaterial,
  Vector3,
  WebGLRenderer,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { afterEach, expect, it, vi } from "vitest";
import { GlbSceneObject } from "./glb-scene-object";

vi.mock("@camera-path/scene-runtime/surface/model/download-scene-file");
vi.mock("./cloud-loading-ring", () => ({
  CloudLoadingRing: ({ position }: { position: [number, number, number] }) => (
    <group name="loading" position={position} />
  ),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function model(id: string, x: number): SceneObject {
  return {
    id,
    name: id,
    project_id: "project",
    library_asset_id: id,
    library_asset_file_id: "main",
    download_url: `/${id}.glb`,
    format: "glb",
    sort_order: x,
    parent_id: null,
    visible: true,
    position: [x, 0, 0],
    quaternion: [0, 0, 0, 1],
    scale: [1, 1, 1],
  };
}

it("renders GLBs independently and drops failed and removed loading rings", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  extend({ Group });
  const scene = new Scene();
  const canvas = document.createElement("canvas");
  const root = createRoot(canvas);
  await root.configure({
    scene,
    frameloop: "never",
    size: { width: 100, height: 100, top: 0, left: 0 },
    gl: Object.assign(
      Object.create(WebGLRenderer.prototype, {
        outputColorSpace: { value: "", writable: true },
      }),
      {
        render: vi.fn(),
        setSize: vi.fn(),
        setPixelRatio: vi.fn(),
        domElement: canvas,
      },
    ) as WebGLRenderer,
  });
  const loaded = new Group();
  loaded.name = "loaded-model";
  const meshes = [new Mesh(new BoxGeometry()), new Mesh(new BoxGeometry())];
  const excluded = [
    new Mesh(new BoxGeometry(), new MeshBasicMaterial({ transparent: true })),
    new Mesh(new BoxGeometry(), new MeshPhysicalMaterial({ transmission: 1 })),
  ];
  loaded.add(meshes[0], new Group().add(meshes[1]), ...excluded);
  const originalMasks = meshes.map((mesh) => mesh.layers.mask);
  const excludedMasks = excluded.map((mesh) => mesh.layers.mask);
  let completeDecode: (() => void) | undefined;
  const decode = vi
    .spyOn(GLTFLoader.prototype, "parseAsync")
    .mockImplementation(
      () =>
        new Promise((resolve) => {
          completeDecode = () =>
            resolve({ scene: loaded, scenes: [loaded] } as Awaited<
              ReturnType<GLTFLoader["parseAsync"]>
            >);
        }),
    );
  const downloads = new Map<
    string,
    { signal: AbortSignal; finish: () => void; fail: () => void }
  >();
  vi.mocked(downloadSceneFile).mockImplementation(
    (url, signal, onProgress) =>
      new Promise((resolve, reject) => {
        onProgress?.({
          phase: "download",
          fraction: 0.5,
          loadedBytes: 1,
          totalBytes: 2,
        });
        downloads.set(url, {
          signal,
          finish: () => resolve(new ArrayBuffer(2)),
          fail: () => reject(new Error("Download failed")),
        });
      }),
  );
  const store = createEditorStore();
  const settings = createUserSettingsStore();
  const entries = [model("ready", 1), model("failed", 2), model("removed", 3)];
  const didLoad = vi.fn();
  const didFail = vi.fn();
  const progress = vi.fn();
  const show = (clouds: SceneObject[]) =>
    root.render(
      <UserSettingsStoreProvider store={settings}>
        <EditorStoreProvider store={store}>
          {clouds.map((cloud) => (
            <GlbSceneObject
              key={cloud.id}
              cloud={cloud}
              effectiveVisible
              parentMatrix={new Matrix4()}
              parentRotation={new Quaternion()}
              worldMatrix={new Matrix4().makeTranslation(...cloud.position)}
              onReady={() => didLoad(cloud.id)}
              onError={(error) => didFail(cloud.id, error.message)}
              onProgress={(event) => progress(cloud.id, event.fraction)}
            />
          ))}
        </EditorStoreProvider>
      </UserSettingsStoreProvider>,
    );
  const rings = () =>
    scene
      .getObjectsByProperty("name", "loading")
      .map((ring) => ring.position.x);

  try {
    await act(async () => {
      show(entries);
    });
    expect(rings()).toEqual([1, 2, 3]);
    expect(progress).toHaveBeenCalledWith("ready", 0.5);
    const select = (selectedObjectId: string | null) =>
      act(async () =>
        store.setState((state) => ({
          sceneInteraction: {
            ...state.sceneInteraction,
            selectedTarget:
              selectedObjectId === null
                ? null
                : { kind: "object", id: selectedObjectId },
          },
        })),
      );
    await select("ready");
    expect(scene.getObjectByName("Selection outline")).toBeUndefined();
    await act(async () => downloads.get("/ready.glb")?.finish());
    expect(rings()).toEqual([1, 2, 3]);
    await act(async () => completeDecode?.());
    expect(rings()).toEqual([2, 3]);
    expect(didLoad.mock.calls).toEqual([["ready"]]);
    expect(scene.getObjectByName("loaded-model")).toBe(loaded);
    expect(scene.getObjectByName("Selection outline")).toBeDefined();
    const outline = scene.getObjectByName("Selection outline") as Mesh;
    const material = outline.material as ShaderMaterial;
    expect(material.uniforms.outlineColor.value.getHexString()).toBe("c57642");
    await act(async () =>
      settings.setState((state) => ({
        userSettings: { ...state.userSettings, accentColor: "#2266ee" },
      })),
    );
    expect(scene.getObjectByName("Selection outline")).toBe(outline);
    expect(material.uniforms.outlineColor.value.getHexString()).toBe("2266ee");
    const selectedMasks = meshes.map((mesh) => mesh.layers.mask);
    for (const [index, mesh] of meshes.entries()) {
      expect(mesh.layers.mask).not.toBe(originalMasks[index]);
      expect(mesh.layers.mask & originalMasks[index]).toBe(
        originalMasks[index],
      );
    }
    expect(excluded.map((mesh) => mesh.layers.mask)).toEqual(excludedMasks);
    await select(null);
    expect(scene.getObjectByName("Selection outline")).toBeUndefined();
    const unselectedMasks = meshes.map((mesh) => mesh.layers.mask);
    expect(unselectedMasks).not.toEqual(selectedMasks);
    expect(unselectedMasks).not.toEqual(originalMasks); // Retain eligibility to occlude other outlines.
    await act(async () =>
      store.setState((state) => ({
        sceneInteraction: {
          ...state.sceneInteraction,
          hoveredObjectId: "ready",
        },
      })),
    );
    expect(scene.getObjectByName("Selection outline")).toBeUndefined();

    await act(async () => downloads.get("/failed.glb")?.fail());
    expect(rings()).toEqual([3]);
    expect(didFail.mock.calls).toEqual([["failed", "Download failed"]]);
    await act(async () => {
      show(entries.slice(0, 2));
    });
    expect(rings()).toEqual([]);
    expect(downloads.get("/removed.glb")?.signal.aborted).toBe(true);
    await act(async () => downloads.get("/removed.glb")?.finish());
    expect(decode).toHaveBeenCalledOnce();
    expect(didLoad).toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
  expect(meshes.map((mesh) => mesh.layers.mask)).toEqual(originalMasks);
});

it("keeps independent GLB placements and mesh hits when a renewed URL joins a held expired GET", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  extend({ Group });
  const scene = new Scene();
  const canvas = document.createElement("canvas");
  const root = createRoot(canvas);
  await root.configure({
    events,
    scene,
    frameloop: "never",
    size: { width: 100, height: 100, top: 0, left: 0 },
    gl: {
      render: vi.fn(),
      setSize: vi.fn(),
      setPixelRatio: vi.fn(),
      domElement: canvas,
    } as unknown as WebGLRenderer,
  });
  const expired = Promise.withResolvers<ArrayBuffer>();
  const download = vi
    .mocked(downloadSceneFile)
    .mockReset()
    .mockReturnValueOnce(expired.promise)
    .mockResolvedValue(new ArrayBuffer(2));
  const sources = new SceneModelSourceCache();
  const backend = {
    container: null,
    createCloud: vi.fn(),
    createHighlightVolume: vi.fn(),
    dispose: vi.fn(),
    invalidate: vi.fn(),
  };
  vi.spyOn(GLTFLoader.prototype, "parseAsync").mockImplementation(async () => {
    const root = new Group();
    const mesh = new Mesh(new BoxGeometry());
    mesh.userData.sceneObjectID = "library-decoy";
    mesh.name = "child-mesh";
    root.add(new Group().add(mesh));
    return { scene: root, scenes: [root] } as Awaited<
      ReturnType<GLTFLoader["parseAsync"]>
    >;
  });
  const store = createEditorStore();
  const settings = createUserSettingsStore();
  const onHit = vi.fn();
  const clouds = [model("instance-a", -1), model("instance-b", 1)].map(
    (item, index) => ({
      ...item,
      library_asset_id: "same-library-asset",
      download_url: index ? "/lease-b.glb" : "/lease-a.glb",
    }),
  );

  const show = (placements: typeof clouds) =>
    root.render(
      <UserSettingsStoreProvider store={settings}>
        <EditorStoreProvider store={store}>
          <SceneSurfaceProvider backend={backend} modelSources={sources}>
            {placements.map((cloud) => (
              <GlbSceneObject
                key={cloud.id}
                cloud={cloud}
                effectiveVisible
                raycastable
                parentMatrix={new Matrix4()}
                parentRotation={new Quaternion()}
                worldMatrix={new Matrix4().makeTranslation(...cloud.position)}
                onSurfacePointerDown={onHit}
              />
            ))}
          </SceneSurfaceProvider>
        </EditorStoreProvider>
      </UserSettingsStoreProvider>,
    );
  try {
    await act(async () => {
      show(clouds.slice(0, 1));
    });
    let state: ReturnType<typeof root.render>;
    await act(async () => {
      state = show(clouds);
    });
    expect(download.mock.calls.map(([url]) => url)).toEqual(["/lease-a.glb"]);
    expect(scene.getObjectsByProperty("name", "child-mesh")).toHaveLength(0);
    await act(async () =>
      expired.reject(new Error("Could not download the model (403)")),
    );
    expect(download.mock.calls.map(([url]) => url)).toEqual([
      "/lease-a.glb",
      "/lease-b.glb",
    ]);
    expect(scene.getObjectsByProperty("name", "child-mesh")).toHaveLength(2);
    scene.updateMatrixWorld(true);
    const { camera } = state!.getState();
    camera.updateMatrixWorld(true);
    for (const [index, cloud] of clouds.entries()) {
      const point = new Vector3(...cloud.position).project(camera);
      const event = new PointerEvent("pointerdown", {
        pointerId: 1,
        pointerType: "mouse",
      });
      Object.defineProperties(event, {
        offsetX: { value: (point.x + 1) * 50 },
        offsetY: { value: (1 - point.y) * 50 },
      });
      await act(async () =>
        state!.getState().events.handlers!.onPointerDown(event),
      );
      expect(onHit).toHaveBeenNthCalledWith(
        index + 1,
        expect.objectContaining({ sceneObjectId: cloud.id, normal: [0, 0, 1] }),
        expect.objectContaining({
          object: expect.objectContaining({ name: "child-mesh" }),
        }),
      );
      expect(onHit.mock.calls[index][0].position[2]).toBeCloseTo(0.5);
    }
  } finally {
    await act(async () => root.unmount());
    sources.dispose();
  }
});
