// @vitest-environment happy-dom
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { getListSceneObjectsQueryKey } from "@camera-path/api/client/generated/client";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { downloadSceneFile } from "@camera-path/scene-runtime/surface/model/download-scene-file";
import { SceneModelSourceCache } from "@camera-path/scene-runtime/surface/model/scene-model-source-cache";
import { SceneSurfaceProvider } from "@camera-path/scene-runtime/surface/ui/scene-surface-provider";
import { SceneFrameCapture } from "@camera-path/scene-runtime/viewport/scene-frame-capture";
import { SceneEvents } from "@camera-path/scene-runtime/viewport/scene-events";
import {
  SceneServicesProvider,
  type SceneServices,
} from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { ViewportFrameCapture } from "@camera-path/scene-runtime/viewport/viewport-frame-capture";
import { ViewportTimelineFrame } from "@camera-path/scene-runtime/viewport/viewport-timeline-frame";
import {
  createEditorStore,
  EditorStoreProvider,
  ResourceScopeProvider,
  createUserSettingsStore,
  UserSettingsStoreProvider,
} from "@camera-path/store";
import type { ScenePresentation } from "@camera-path/store/editor-store";
import type { CommentSceneProposal, SceneObject } from "@camera-path/types/api";
import { createRoot, extend } from "@react-three/fiber";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { BoxGeometry, Group, Mesh, Scene, type WebGLRenderer } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { afterEach, expect, it, vi } from "vitest";
import { SceneModels } from "./scene";
import { SceneClouds } from "./scene-clouds";

vi.mock("@camera-path/scene-runtime/surface/model/download-scene-file");
vi.mock("./cloud-loading-ring", () => ({ CloudLoadingRing: () => null }));
const native = vi.hoisted(() => ({
  frameCapture: undefined as ViewportFrameCapture | undefined,
  viewport: undefined as object | undefined,
}));
vi.mock(
  "@camera-path/scene-runtime/viewport/viewport-provider",
  async (load) => ({
    ...(await load<
      typeof import("@camera-path/scene-runtime/viewport/viewport-provider")
    >()),
    useViewportServices: () =>
      native.viewport ?? { frameCapture: native.frameCapture },
  }),
);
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

async function fixture(objects: SceneObject[], withRemainingProposal = false) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  extend({ Group });
  const scene = new Scene(),
    canvas = document.createElement("canvas"),
    root = createRoot(canvas);
  canvas.width = canvas.height = 100;
  canvas.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100);
  const draw = vi.fn();
  let contextLost = false;
  let fiber: ReturnType<typeof root.render>;
  await root.configure({
    scene,
    frameloop: "never",
    size: { width: 100, height: 100, top: 0, left: 0 },
    gl: {
      render: draw,
      setSize: vi.fn(),
      setPixelRatio: vi.fn(),
      domElement: canvas,
      getRenderTarget: () => null,
      getContext: () => ({ isContextLost: () => contextLost }),
    } as unknown as WebGLRenderer,
  });
  const store = createEditorStore(),
    settings = createUserSettingsStore();
  let successor: ScenePresentation = { objects };
  const handoff = {
    held: { objects: [] },
    heldTrajectory: null,
    base: { etag: '"7"', objects: [] },
  };
  const changeRetry = (assetRetry?: object) =>
    store.setState({
      sceneApplyHandoff: { ...handoff, successor, assetRetry },
    });
  const onReady = vi.fn(),
    onLoading = vi.fn(),
    onError = vi.fn(),
    ordinaryReady = vi.fn(),
    ordinaryError = vi.fn();
  const sources = new SceneModelSourceCache();
  const backend = {
    container: null,
    createCloud: vi.fn(),
    createHighlightVolume: vi.fn(),
    dispose: vi.fn(),
    invalidate: vi.fn(),
    beginViewportVisibility: () => ({
      ready: () => true,
      draw: (render: () => void) => render(),
      dispose: vi.fn(),
    }),
  };
  const timeline = new ViewportTimelineFrame(scene, backend);
  const acknowledged = vi.fn();
  let app: ReturnType<typeof createEditorActions> | undefined;
  let appClient: QueryClient | undefined;
  let disconnectApp: (() => void) | undefined;
  let disconnectReplacement: (() => void) | undefined;
  const setMessage = vi.fn();
  const reportBounds = vi.fn();
  const presentationBounds = new Map<string, unknown>();
  const reportPresentationBounds = vi.fn<
    NonNullable<SceneServices["reportPresentationBounds"]>
  >((stamp, id, bounds, failure) => {
    if (failure && !store.getState().sceneApplyHandoff)
      app?.invalidateSceneReviewFrame(stamp);
    if (bounds) presentationBounds.set(id, bounds);
    else presentationBounds.delete(id);
  });
  const failReview = vi.fn<NonNullable<SceneServices["failReview"]>>(
    (stamp, _error, object) => {
      if (object && !app?.failSceneApplyAsset(stamp, object))
        app?.failPendingSceneAsset(stamp, object);
    },
  );
  const matchesAttempt = (candidate: ScenePresentation, retry?: object) => {
    const active = store.getState().sceneApplyHandoff;
    return active?.successor === candidate && active.assetRetry === retry;
  };
  let paired = true;
  let requested = new Set<string>();
  let retirementObservers = 0;
  function observeRetirement(
    current: () => boolean | undefined,
    retire: () => void,
  ) {
    const renderer = native.frameCapture;
    if (!renderer) return () => {};
    const unsubscribe = renderer.observeRendererSession(() => {
      if (current() === false) retire();
    });
    retirementObservers++;
    return () => {
      retirementObservers--;
      unsubscribe();
    };
  }
  function show(
    items: SceneObject[],
    retry?: object,
    side?: "ordinary" | "retained" | "provisional" | "published",
    retained = items,
  ) {
    const candidate = successor;
    const shared = {
      resourceKeyForCloud: () => undefined,
      onReady: ordinaryReady,
      onLoading: vi.fn(),
      onError: ordinaryError,
    };
    const readPublication = () => {
      const { sceneApplyHandoff, pendingScenePreview } = store.getState();
      return !sceneApplyHandoff &&
        pendingScenePreview?.presentation === candidate
        ? pendingScenePreview.publishedApply
        : undefined;
    };
    const ordinary = side === "ordinary" || side === "published";
    const publication = ordinary ? readPublication() : undefined;
    const publishedApply = publication && {
      ...publication,
      canTransfer: () => readPublication() === publication,
      observeRetirement: (retire: () => void) =>
        observeRetirement(publication.rendererCurrent, retire),
    };
    const presenting =
      side === "provisional" ||
      side === "published" ||
      (withRemainingProposal && ordinary);
    const canFinishPublished = () => {
      const receipt = readPublication();
      return !!receipt && receipt.retry === retry && receipt.rendererCurrent();
    };
    const observePublishedRetirement = (retire: () => void) =>
      observeRetirement(() => {
        const receipt = readPublication();
        if (receipt?.retry === retry) return receipt?.rendererCurrent();
      }, retire);
    const effectiveVisibility = paired
      ? new Map(items.map(({ id }) => [id, requested.has(id)]))
      : undefined;
    const display = side === "retained" ? retained : side ? items : [];
    return (fiber = root.render(
      <UserSettingsStoreProvider store={settings}>
        <EditorStoreProvider store={store}>
          <SceneSurfaceProvider backend={backend} modelSources={sources}>
            {app && (
              <SceneFrameCapture
                after={presenting ? candidate : undefined}
                readyHandoff={ordinary ? undefined : candidate}
                timeline={{
                  owner: timeline,
                  source: {
                    revision: 8,
                    objects: items.map(({ id, visible }) => ({
                      id,
                      parent_id: null,
                      visible,
                    })),
                    tracks: items
                      .filter(({ visible }) => !visible)
                      .map(({ id }) => ({
                        property: "visible",
                        enabled: true,
                        target: { kind: "placement", id },
                        keys: [
                          { id: "show", time_seconds: 1, value: true },
                          { id: "hide", time_seconds: 2, value: false },
                        ],
                      })),
                  },
                  readElapsedSeconds: () => store.getState().playback.elapsed,
                  canSubmit: () => ordinary || matchesAttempt(candidate, retry),
                  report: vi.fn(),
                }}
                canSubmitSuccessor={
                  ordinary
                    ? undefined
                    : (visible) =>
                        matchesAttempt(candidate, retry) &&
                        items.every(
                          ({ id, visible: authored }) =>
                            authored || visible?.get(id) === false,
                        )
                }
                onReviewFrame={(stamp, route, rendererCurrent, visibility) => {
                  if (ordinary)
                    app?.recordSceneReviewFrame(
                      stamp,
                      items.every(
                        ({ id }) =>
                          visibility?.get(id) === false ||
                          presentationBounds.has(id),
                      ),
                      route,
                      rendererCurrent,
                    );
                }}
                onHandoffFrame={(stamp, displayed) => {
                  if (!displayed || !matchesAttempt(stamp, retry)) return;
                  const rendererCurrent =
                    native.frameCapture?.capturePresentedRenderer();
                  expect(rendererCurrent?.()).toBe(true);
                  acknowledged(stamp);
                  app!.completeSceneApplyHandoff(stamp, rendererCurrent);
                }}
              />
            )}
            {withRemainingProposal && app && appClient ? (
              <QueryClientProvider client={appClient}>
                <AuthProvider>
                  <ResourceScopeProvider projectId="project">
                    <EditorActionsProvider actions={app}>
                      <SceneServicesProvider
                        value={{
                          backend,
                          dark: false,
                          interactive: false,
                          canEdit: true,
                          bottomInset: 0,
                          depthSupported: false,
                          radius: null,
                          surfaceBounds: {},
                          orbitTarget: [0, 0, 0],
                          setOrbitTarget: () => {},
                          frame: () => {},
                          reportBounds,
                          requestDepth: () => {},
                          renderObjects: display,
                          reviewAfter: presenting ? candidate : undefined,
                          publishedApply,
                          applyHandoff: ordinary
                            ? undefined
                            : {
                                successor: candidate,
                                successorObjects: items,
                                successorVisibility: effectiveVisibility,
                                assetRetry: retry,
                                canReportSuccessorModels: () =>
                                  matchesAttempt(candidate, retry),
                                canFinishPublishedModels: canFinishPublished,
                                observePublishedModelRetirement:
                                  observePublishedRetirement,
                                canRecoverSuccessorModel: (id) =>
                                  paired && requested.has(id),
                              },
                          reportPresentationBounds,
                          failReview,
                        }}
                      >
                        <SceneModels />
                      </SceneServicesProvider>
                    </EditorActionsProvider>
                  </ResourceScopeProvider>
                </AuthProvider>
              </QueryClientProvider>
            ) : (
              <SceneClouds
                {...shared}
                publishedApply={
                  side === "ordinary" ? publishedApply : undefined
                }
                clouds={display}
                boundsSource={presenting ? candidate : undefined}
                preview={null}
                placed={null}
                interactive={false}
                surfaceEvents={{}}
                preparing={
                  side === "published" || side === "ordinary"
                    ? undefined
                    : {
                        ...shared,
                        clouds: items,
                        boundsSource: candidate,
                        retry,
                        effectiveVisibility,
                        onReady: (id, info) => onReady(retry, id, info),
                        onLoading: (id) => onLoading(retry, id),
                        onError: (id, error) => onError(retry, id, error),
                        canReport: () => matchesAttempt(candidate, retry),
                        canFinishPublished,
                        observePublishedRetirement,
                        canRecover: (id) => paired && requested.has(id),
                      }
                }
              />
            )}
          </SceneSurfaceProvider>
        </EditorStoreProvider>
      </UserSettingsStoreProvider>,
    ));
  }
  function parsed(name: string) {
    const scene = new Group().add(new Mesh(new BoxGeometry()));
    scene.name = name;
    return { scene, scenes: [scene] } as Awaited<
      ReturnType<GLTFLoader["parseAsync"]>
    >;
  }
  return {
    scene,
    show,
    changeRetry,
    parsed,
    onReady,
    onLoading,
    onError,
    ordinaryReady,
    ordinaryError,
    sources,
    setMessage,
    reportBounds,
    reportPresentationBounds,
    presentationBounds,
    failReview,
    loseRenderer: () => {
      contextLost = true;
      canvas.dispatchEvent(new Event("webglcontextlost"));
    },
    restoreRenderer: () => {
      contextLost = false;
      canvas.dispatchEvent(new Event("webglcontextrestored"));
    },
    replaceRenderer: () => {
      disconnectReplacement = native.frameCapture!.connect(() => {});
    },
    mountedOwner: (id: string) =>
      scene
        .getObjectsByProperty("type", "Group")
        .find((group) => group.userData.sceneObjectID === id),
    draw,
    acknowledged,
    step: (elapsed: number) => {
      store.setState({ playback: { ...store.getState().playback, elapsed } });
      fiber.getState().advance(elapsed, true);
    },
    getHandoff: () => store.getState().sceneApplyHandoff,
    getPublication: () => store.getState().pendingScenePreview?.publishedApply,
    retirementObservers: () => retirementObservers,
    retirePublication: () => app?.clearPendingScenePreview(),
    beginNativeApply: (retry?: object) => {
      native.frameCapture = new ViewportFrameCapture();
      native.viewport = {
        frameCapture: native.frameCapture,
        events: new SceneEvents(),
        setMessage,
        setGroupPresentationOffsets: () => {},
      };
      const actions = (app = createEditorActions(store));
      const client = (appClient = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
      }));
      client.setQueryData(editorSessionQueryKey, {
        user_id: "editor",
        username: "editor",
      });
      const authority = actions.connectSceneReviewAuthority("project", client);
      let base = { objects: [] as SceneObject[], etag: '"7"' };
      const viewport = actions.connectSceneReview("project", () => base);
      const editor = actions.getSceneReviewEditor("project")!;
      const selection = { kind: "comment", id: "pin" } as const;
      const neighbor = { kind: "comment", id: "neighbor" } as const;
      const proposal: CommentSceneProposal = {
        state: "draft",
        pin_id: "pin",
        pin_ids: ["pin"],
        proposal_id: "proposal",
        revision: 1,
        receipt: null,
        operations: [
          { op: "set_viewport_background", changes: { light: "#ff0000" } },
        ],
      };
      const disjoint: CommentSceneProposal[] = withRemainingProposal
        ? [
            {
              ...proposal,
              pin_id: "neighbor",
              pin_ids: ["neighbor"],
              proposal_id: "neighbor-proposal",
              operations: [
                { op: "set_viewport_vignette", changes: { enabled: true } },
              ],
            },
          ]
        : [];
      function publish(proposals: CommentSceneProposal[]) {
        expect(
          actions.providePendingScenePreview(
            base,
            {
              scene_revision: Number(base.etag.slice(1, -1)),
              proposals,
              protected_object_ids: [],
            },
            new Map(),
            editor,
          ),
        ).toBe(true);
        return store.getState().pendingScenePreview!.presentation;
      }
      actions.selectMobilePoint(selection);
      const displayed = publish([proposal, ...disjoint]);
      actions.recordSceneReviewFrame(displayed, true, null);
      const pair = actions.getPendingReviewedPair(displayed, selection)!;
      expect(pair).toBeTruthy();
      const job = actions.holdAppliedPresentation(pair, editor, displayed)!;
      base = { objects, etag: '"8"' };
      viewport.checkCanonical();
      client.setQueryData(getListSceneObjectsQueryKey("project"), {
        status: 200,
        headers: new Headers({ ETag: base.etag }),
        data: objects,
      });
      successor = publish(disjoint);
      job.verified(base);
      expect(store.getState().sceneApplyHandoff?.successor).toBe(successor);
      store.setState(({ sceneApplyHandoff }) => ({
        sceneApplyHandoff: { ...sceneApplyHandoff!, assetRetry: retry },
      }));
      disconnectApp = () => {
        viewport.disconnect();
        authority();
        client.clear();
      };
      return {
        successor,
        remainingPair: () =>
          actions.getPendingReviewedPair(successor, neighbor),
        selectRemaining: () => actions.selectMobilePoint(neighbor),
        remainingRendered: () => store.getState().pendingScenePreview?.rendered,
        cancel: job.reject,
        replace: () => {
          base = { objects, etag: '"9"' };
          viewport.checkCanonical();
          successor = publish(disjoint);
        },
      };
    },
    replaceSuccessor: (assetRetry?: object) => {
      successor = { objects };
      changeRetry(assetRetry);
    },
    require: (...ids: string[]) => {
      requested = new Set(ids);
    },
    setPaired: (value: boolean) => {
      paired = value;
    },
    close: async () => {
      await act(async () => root.unmount());
      sources.dispose();
      disconnectReplacement?.();
      disconnectApp?.();
      native.frameCapture = undefined;
      native.viewport = undefined;
    },
  };
}

it.each([
  ["after", "loss", "sole"],
  ["after", "replacement", "shared"],
  ["before", "replacement", "sole"],
] as const)(
  "releases its held body on renderer %s-commit %s with a %s transfer",
  async (when, retirement, sharing) => {
    const glb = { ...model("held-body", 0), visible: false };
    const peer = { ...glb, id: "body-peer", name: "body-peer" };
    const fresh = { ...glb, id: "new-body-owner", name: "new-body-owner" };
    const items = [glb];
    const ordinary = sharing === "shared" ? [glb, peer] : items;
    const f = await fixture(items);
    const actual = await vi.importActual<
      typeof import("@camera-path/scene-runtime/surface/model/download-scene-file")
    >("@camera-path/scene-runtime/surface/model/download-scene-file");
    vi.mocked(downloadSceneFile)
      .mockReset()
      .mockImplementation(actual.downloadSceneFile);
    const ready =
      Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start: ready.resolve,
      cancel,
    });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(body, { headers: { "Content-Length": "8" } }),
      )
      .mockImplementation(async () => new Response(new ArrayBuffer(8)));
    vi.stubGlobal("fetch", fetch);
    const acquire = vi.spyOn(f.sources, "acquire");
    const parse = vi
      .spyOn(GLTFLoader.prototype, "parseAsync")
      .mockResolvedValueOnce(f.parsed("first live decode"))
      .mockResolvedValueOnce(f.parsed("second live decode"));
    try {
      const { successor } = f.beginNativeApply();
      f.require(glb.id);
      await act(async () => f.show(items));
      expect(body.locked).toBe(true);
      expect(fetch).toHaveBeenCalledOnce();
      f.require();
      await act(async () => f.show(items, undefined, "provisional"));
      const owner = f.mountedOwner(glb.id);
      expect(owner).toBeDefined();
      await act(async () => f.step(2));
      expect(f.acknowledged).toHaveBeenCalledExactlyOnceWith(successor);
      expect(f.getHandoff()).toBeNull();
      if (when === "after")
        await act(async () => f.show(ordinary, undefined, "ordinary"));
      const [old, sibling] = acquire.mock.calls.map(([, , signal]) => signal);
      const request = fetch.mock.calls[0]![1]!.signal!;
      expect(old!.aborted).toBe(false);
      expect(request.aborted).toBe(false);
      expect(acquire).toHaveBeenCalledTimes(sharing === "shared" ? 2 : 1);
      expect(f.retirementObservers()).toBe(1);
      await act(async () => {
        if (retirement === "loss") f.loseRenderer();
        else f.replaceRenderer();
        // Check the placement's lease in the retirement turn, before any
        // body/read/decode settlement and before another React render.
        expect(old!.aborted).toBe(true);
        expect(f.retirementObservers()).toBe(0);
      });
      expect(f.sources.signal.aborted).toBe(false);
      expect(f.mountedOwner(glb.id)).toBe(owner);
      expect(request.aborted).toBe(sharing === "sole");
      expect(cancel).toHaveBeenCalledTimes(sharing === "sole" ? 1 : 0);
      expect(fetch).toHaveBeenCalledOnce();
      expect(parse).not.toHaveBeenCalled();
      if (retirement === "loss") await act(async () => f.restoreRenderer());
      if (when === "before")
        await act(async () => f.show(ordinary, undefined, "ordinary"));
      expect(fetch).toHaveBeenCalledOnce();
      if (sharing === "shared") {
        expect(sibling?.aborted).toBe(false);
        const writer = await ready.promise;
        await act(async () => {
          writer.enqueue(new Uint8Array(8));
          writer.close();
        });
        expect(f.ordinaryReady).toHaveBeenCalledExactlyOnceWith(
          peer.id,
          expect.any(Object),
        );
      }
      const peerMesh = f.scene.getObjectByName("first live decode");
      await act(async () =>
        f.show([...ordinary, fresh], undefined, "ordinary"),
      );
      expect(f.mountedOwner(glb.id)).toBe(owner);
      // Adding the fresh placement can re-report the peer's existing bounds.
      if (sharing === "shared")
        expect(f.scene.getObjectByName("first live decode")).toBe(peerMesh);
      expect(
        f.ordinaryReady.mock.calls
          .map(([id]) => id)
          .filter((id) => id !== peer.id),
      ).toEqual([fresh.id]);
      expect(fetch).toHaveBeenCalledTimes(sharing === "shared" ? 1 : 2);
      expect(parse).toHaveBeenCalledTimes(sharing === "shared" ? 2 : 1);
      expect(f.onReady).not.toHaveBeenCalled();
      expect(f.onError).not.toHaveBeenCalled();
      expect(f.ordinaryError).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  },
);

it.each([
  ["before", "replacement"],
  ["after", "loss"],
] as const)(
  "detaches the provisional GLB retired by %s-commit renderer %s before reporting bounds",
  async (when, retirement) => {
    const glb = { ...model("attached-provisional", 0), visible: false };
    const items = [glb];
    const f = await fixture(items);
    const decode =
      Promise.withResolvers<Awaited<ReturnType<GLTFLoader["parseAsync"]>>>();
    const result = f.parsed("partially published mesh");
    const dispose = vi.spyOn(
      (result.scene.children[0] as Mesh).geometry,
      "dispose",
    );
    const remove = vi.fn();
    result.scene.addEventListener("removed", remove);
    const download = vi
      .mocked(downloadSceneFile)
      .mockReset()
      .mockResolvedValue(new ArrayBuffer(8));
    const parse = vi
      .spyOn(GLTFLoader.prototype, "parseAsync")
      .mockReturnValueOnce(decode.promise);
    try {
      const { successor } = f.beginNativeApply();
      f.require(glb.id);
      await act(async () => f.show(items));
      expect(parse).toHaveBeenCalledOnce();
      f.require();
      await act(async () => f.show(items, undefined, "provisional"));
      const owner = f.mountedOwner(glb.id);
      expect(owner).toBeDefined();
      await act(async () => f.step(2));
      expect(f.acknowledged).toHaveBeenCalledExactlyOnceWith(successor);
      expect(f.getHandoff()).toBeNull();
      if (when === "after")
        await act(async () => f.show(items, undefined, "ordinary"));
      const atAttach = vi.fn(() => {
        expect(result.scene.parent).toBeTruthy();
        expect(f.ordinaryReady).not.toHaveBeenCalled();
        if (retirement === "loss") f.loseRenderer();
        else f.replaceRenderer();
      });
      result.scene.addEventListener("added", atAttach);
      await act(async () => decode.resolve(result));
      expect(atAttach).toHaveBeenCalledOnce();
      expect(result.scene.parent).toBeNull();
      expect(dispose).toHaveBeenCalledOnce();
      expect(remove).toHaveBeenCalledOnce();
      expect(f.sources.signal.aborted).toBe(false);
      if (retirement === "loss") await act(async () => f.restoreRenderer());
      await act(async () => f.show(items, undefined, "ordinary"));
      expect(f.mountedOwner(glb.id)).toBe(owner);
      expect(f.scene.getObjectByName(result.scene.name)).toBeUndefined();
      expect(dispose).toHaveBeenCalledOnce();
      expect(download).toHaveBeenCalledOnce();
      expect(f.ordinaryReady).not.toHaveBeenCalled();
      expect(f.ordinaryError).not.toHaveBeenCalled();
      expect(f.onReady).not.toHaveBeenCalled();
      expect(f.onError).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
    expect(dispose).toHaveBeenCalledOnce();
  },
);

it("keeps a verified ordinary mesh on renderer retirement and restoration", async () => {
  const glb = { ...model("finished-transfer", 0), visible: false };
  const items = [glb];
  const f = await fixture(items);
  const decode =
    Promise.withResolvers<Awaited<ReturnType<GLTFLoader["parseAsync"]>>>();
  const result = f.parsed("reported ordinary mesh");
  const dispose = vi.spyOn(
    (result.scene.children[0] as Mesh).geometry,
    "dispose",
  );
  const download = vi
    .mocked(downloadSceneFile)
    .mockReset()
    .mockResolvedValue(new ArrayBuffer(8));
  vi.spyOn(GLTFLoader.prototype, "parseAsync").mockReturnValueOnce(
    decode.promise,
  );
  try {
    f.beginNativeApply();
    f.require(glb.id);
    await act(async () => f.show(items));
    f.require();
    await act(async () => f.show(items, undefined, "provisional"));
    await act(async () => f.step(2));
    expect(f.acknowledged).toHaveBeenCalledOnce();
    await act(async () => f.show(items, undefined, "ordinary"));
    expect(f.retirementObservers()).toBe(1);
    await act(async () => decode.resolve(result));
    expect(f.ordinaryReady).toHaveBeenCalledExactlyOnceWith(
      glb.id,
      expect.any(Object),
    );
    const parent = result.scene.parent;
    expect(parent).not.toBeNull();
    expect(f.retirementObservers()).toBe(0);
    await act(async () => f.loseRenderer());
    await act(async () => f.restoreRenderer());
    expect(result.scene.parent).toBe(parent);
    expect(dispose).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledOnce();
    expect(f.ordinaryReady).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
  expect(dispose).toHaveBeenCalledOnce();
});

it("reports a transferred hidden failure as an ordinary warning while a remaining proposal owns the bounds", async () => {
  const hidden = { ...model("hidden-failure", 0), visible: false };
  const ordinaryHidden = { ...model("other-hidden", 1), visible: false };
  const healthy = model("healthy-neighbor", 2);
  const items = [hidden, ordinaryHidden, healthy];
  const f = await fixture(items, true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json([])),
  );
  const old = Promise.withResolvers<ArrayBuffer>(),
    other = Promise.withResolvers<ArrayBuffer>();
  const download = vi
    .mocked(downloadSceneFile)
    .mockReset()
    .mockImplementation((url) => {
      if (url === hidden.download_url) return old.promise;
      if (url === ordinaryHidden.download_url) return other.promise;
      return Promise.resolve(new ArrayBuffer(8));
    });
  const acquire = vi.spyOn(f.sources, "acquire");
  const parse = vi
    .spyOn(GLTFLoader.prototype, "parseAsync")
    .mockResolvedValue(f.parsed("healthy ordinary owner"));
  const failures = () =>
    f.setMessage.mock.calls.filter(
      ([id, message]) => id !== "scene-models.error" && message?.error,
    );
  const error = new Error("terminal staged failure");
  try {
    const retry = {};
    const { successor, selectRemaining, remainingPair, remainingRendered } =
      f.beginNativeApply(retry);
    expect(successor.appearance?.vignette?.enabled).toBe(true);
    expect(successor.objects).toEqual(items);
    f.require(hidden.id, healthy.id);
    await act(async () => f.show(items, retry));
    expect(download.mock.calls.map(([url]) => url)).toEqual([
      hidden.download_url,
      healthy.download_url,
    ]);
    await act(async () => f.step(1));
    expect(f.acknowledged).not.toHaveBeenCalled();
    f.require(healthy.id);
    await act(async () => f.show(items, retry, "provisional"));
    await act(async () => old.reject(error));
    expect(failures()).toEqual([]);
    expect(f.failReview).not.toHaveBeenCalled();
    await act(async () => f.step(2));
    expect(f.acknowledged).toHaveBeenCalledExactlyOnceWith(successor);
    expect(f.getHandoff()).toBeNull();
    f.reportPresentationBounds.mockClear();
    await act(async () => f.show(items, undefined, "ordinary"));
    await act(async () => {
      selectRemaining();
      f.step(3);
    });
    const peerBounds = f.presentationBounds.get(healthy.id);
    expect(peerBounds).toBeDefined();
    expect(remainingPair()?.pinId).toBe("neighbor");
    expect(remainingRendered()).toBe(true);
    expect(failures()).toEqual([
      [
        `scene-models.${hidden.id}`,
        {
          text: `${hidden.name}: ${error.message}`,
          error: true,
        },
      ],
    ]);
    await act(async () =>
      other.reject(new Error("untransferred hidden failure")),
    );
    await act(async () => f.show(items, undefined, "ordinary"));
    expect(failures()).toHaveLength(1);
    expect(f.failReview).not.toHaveBeenCalled();
    expect(
      f.reportPresentationBounds.mock.calls.filter(
        ([, id]) => id !== healthy.id,
      ),
    ).toEqual([]);
    expect(f.presentationBounds.get(healthy.id)).toEqual(peerBounds);
    expect(remainingRendered()).toBe(true);
    expect(remainingPair()?.pinId).toBe("neighbor");
    expect(download).toHaveBeenCalledTimes(3);
    expect(acquire).toHaveBeenCalledTimes(3);
    expect(parse).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});

it.each([
  ["before", "resolve"],
  ["before", "reject"],
  ["after", "resolve"],
  ["after", "reject"],
] as const)(
  "retires a decoder on a real renderer loss %s recipient commit (late %s)",
  async (when, outcome) => {
    const old = { ...model("transferred", 0), visible: false };
    const items = [old];
    const f = await fixture(items);
    const pending =
      Promise.withResolvers<Awaited<ReturnType<GLTFLoader["parseAsync"]>>>();
    const retired = f.parsed("retired mesh"),
      fresh = f.parsed("fresh renderer mesh");
    const dispose = vi.spyOn(
      (retired.scene.children[0] as Mesh).geometry,
      "dispose",
    );
    const download = vi
      .mocked(downloadSceneFile)
      .mockReset()
      .mockResolvedValue(new ArrayBuffer(8));
    const parse = vi
      .spyOn(GLTFLoader.prototype, "parseAsync")
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(fresh);
    try {
      const { successor } = f.beginNativeApply();
      f.require(old.id);
      await act(async () => f.show(items));
      expect(parse).toHaveBeenCalledOnce();
      f.require();
      await act(async () => f.show(items, undefined, "provisional"));
      const findOwner = () =>
        f.scene
          .getObjectsByProperty("type", "Group")
          .find((group) => group.userData.sceneObjectID === old.id);
      const owner = findOwner();
      expect(owner).toBeDefined();
      await act(async () => f.step(2));
      expect(f.acknowledged).toHaveBeenCalledExactlyOnceWith(successor);
      expect(f.getHandoff()).toBeNull();
      if (when === "after")
        await act(async () => f.show(items, undefined, "ordinary"));
      expect(download).toHaveBeenCalledOnce();
      expect(findOwner()).toBe(owner);
      const admitted = native.frameCapture!.capturePresentedRenderer()!;
      expect(admitted()).toBe(true);
      await act(async () => f.loseRenderer());
      expect(native.frameCapture!.error).toMatch(/context was lost/);
      expect(admitted()).toBe(false);
      // Exercise same-context restore before a late success, and loss still
      // active at the late rejection. Neither retires the binary source cache.
      if (outcome === "resolve") await act(async () => f.restoreRenderer());
      await act(async () => {
        if (outcome === "resolve") pending.resolve(retired);
        else pending.reject(new Error("retired renderer decode rejected"));
      });
      expect(admitted()).toBe(false);
      expect(f.sources.signal.aborted).toBe(false);
      expect(findOwner()).toBe(owner);
      expect({
        staleMesh: !!f.scene.getObjectByName("retired mesh"),
        disposed: dispose.mock.calls.length,
        ordinaryReady: f.ordinaryReady.mock.calls.length,
        ordinaryError: f.ordinaryError.mock.calls.length,
      }).toEqual({
        staleMesh: false,
        disposed: outcome === "resolve" ? 1 : 0,
        ordinaryReady: 0,
        ordinaryError: 0,
      });
      if (outcome === "reject") await act(async () => f.restoreRenderer());
      const next = { ...old, id: "fresh-owner", name: "fresh-owner" };
      await act(async () => f.show(items, undefined, "ordinary"));
      expect(download).toHaveBeenCalledOnce();
      await act(async () => f.show([old, next], undefined, "ordinary"));
      expect(findOwner()).toBe(owner);
      expect(f.scene.getObjectByName("fresh renderer mesh")).toBe(fresh.scene);
      expect(f.ordinaryReady).toHaveBeenCalledExactlyOnceWith(
        next.id,
        expect.any(Object),
      );
      expect(f.ordinaryError).not.toHaveBeenCalled();
      expect(download).toHaveBeenCalledTimes(2);
      expect(parse).toHaveBeenCalledTimes(2);
      expect(f.onReady).not.toHaveBeenCalled();
      expect(f.onError).not.toHaveBeenCalled();
      expect(f.onLoading).toHaveBeenCalledOnce();
    } finally {
      await f.close();
    }
  },
);

it.each([
  "download",
  "decode",
  "terminal error",
  "decode before publish commit",
  "decode after publication receipt drops",
] as const)(
  "keeps a hidden GLB's %s across a completed native Apply publication",
  async (phase) => {
    const glb = { ...model("hidden-successor", 0), visible: false };
    const items = [glb],
      retry = {};
    const f = await fixture(items);
    const bytes = Promise.withResolvers<ArrayBuffer>();
    const decode =
      Promise.withResolvers<Awaited<ReturnType<GLTFLoader["parseAsync"]>>>();
    const original = f.parsed("original hidden mesh");
    const dispose = vi.spyOn(
      (original.scene.children[0] as Mesh).geometry,
      "dispose",
    );
    const error = new Error("failed before publication");
    const download = vi
      .mocked(downloadSceneFile)
      .mockReset()
      .mockReturnValueOnce(bytes.promise)
      .mockReturnValue(Promise.withResolvers<ArrayBuffer>().promise);
    const acquire = vi.spyOn(f.sources, "acquire");
    const parse = vi
      .spyOn(GLTFLoader.prototype, "parseAsync")
      .mockReturnValue(decode.promise);
    try {
      const { successor } = f.beginNativeApply(retry);
      await act(async () => f.show(items, retry));
      expect(download).not.toHaveBeenCalled();
      f.require(glb.id);
      await act(async () => f.show(items, retry));
      expect(download).toHaveBeenCalledOnce();
      if (phase.startsWith("decode"))
        await act(async () => bytes.resolve(new ArrayBuffer(8)));
      await act(async () => f.step(1));
      expect(f.draw).not.toHaveBeenCalled();
      expect(f.acknowledged).not.toHaveBeenCalled();

      f.require();
      await act(async () => f.show(items, retry, "provisional"));
      if (phase === "terminal error")
        await act(async () => bytes.reject(error));
      expect(f.onReady).not.toHaveBeenCalled();
      expect(f.onError).not.toHaveBeenCalled();
      await act(async () => f.step(2));
      expect(f.draw).toHaveBeenCalledOnce();
      expect(f.acknowledged).toHaveBeenCalledExactlyOnceWith(successor);
      expect(f.getHandoff()).toBeNull();
      if (phase === "decode before publish commit") {
        await act(async () => decode.resolve(original));
        expect(f.onReady).not.toHaveBeenCalled();
        expect(f.ordinaryReady).not.toHaveBeenCalled();
      }
      await act(async () => f.show(items, undefined, "ordinary"));
      if (phase === "decode after publication receipt drops") {
        const receipt = f.getPublication();
        expect(receipt?.rendererCurrent()).toBe(true);
        await act(async () => f.retirePublication());
        expect(f.getPublication()).toBeUndefined();
        expect(receipt?.rendererCurrent()).toBe(true);
        await act(async () => f.show(items, undefined, "ordinary"));
      }
      expect({
        requests: download.mock.calls.length,
        consumers: acquire.mock.calls.length,
        parses: parse.mock.calls.length,
      }).toEqual({
        requests: 1,
        consumers: 1,
        parses: phase.startsWith("decode") ? 1 : 0,
      });
      if (phase === "terminal error") {
        expect(f.ordinaryError).toHaveBeenCalledExactlyOnceWith(glb.id, error);
        expect(f.ordinaryReady).not.toHaveBeenCalled();
      } else {
        if (phase === "download")
          await act(async () => bytes.resolve(new ArrayBuffer(8)));
        if (phase !== "decode before publish commit")
          await act(async () => decode.resolve(original));
        expect(f.ordinaryReady).toHaveBeenCalledExactlyOnceWith(
          glb.id,
          expect.any(Object),
        );
        expect(f.scene.getObjectByName("original hidden mesh")).toBe(
          original.scene,
        );
        expect(dispose).not.toHaveBeenCalled();
        expect(f.ordinaryError).not.toHaveBeenCalled();
      }
      await act(async () => f.show(items, undefined, "ordinary"));
      expect(download).toHaveBeenCalledOnce();
      expect(acquire).toHaveBeenCalledOnce();
      expect(parse).toHaveBeenCalledTimes(phase === "terminal error" ? 0 : 1);
      expect(f.ordinaryError).toHaveBeenCalledTimes(
        phase === "terminal error" ? 1 : 0,
      );
      expect(f.ordinaryReady).toHaveBeenCalledTimes(
        phase === "terminal error" ? 0 : 1,
      );
      expect(f.onLoading).toHaveBeenCalledTimes(
        phase === "terminal error" ? 2 : 1,
      );
      expect(f.onReady).not.toHaveBeenCalled();
      expect(f.onError).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  },
);

it.each([
  "cancel",
  "replace with equal file",
  "revoke read",
  "retire admitted renderer",
] as const)("does not promote a hidden GLB after %s", async (ending) => {
  const glb = { ...model("retired-hidden", 0), visible: false };
  const items = [glb];
  const f = await fixture(items);
  const decode =
    Promise.withResolvers<Awaited<ReturnType<GLTFLoader["parseAsync"]>>>();
  const original = f.parsed("retired hidden mesh");
  const dispose = vi.spyOn(
    (original.scene.children[0] as Mesh).geometry,
    "dispose",
  );
  const download = vi
    .mocked(downloadSceneFile)
    .mockReset()
    .mockResolvedValueOnce(new ArrayBuffer(8))
    .mockReturnValue(Promise.withResolvers<ArrayBuffer>().promise);
  const parse = vi
    .spyOn(GLTFLoader.prototype, "parseAsync")
    .mockReturnValue(decode.promise);
  try {
    const { successor, cancel, replace } = f.beginNativeApply();
    f.require(glb.id);
    await act(async () => f.show(items));
    expect(parse).toHaveBeenCalledOnce();
    f.require();
    await act(async () => f.show(items, undefined, "provisional"));
    if (ending === "cancel") {
      cancel();
      await act(async () => f.show(items, undefined, "ordinary"));
    } else if (ending === "replace with equal file") {
      replace();
      expect(f.getHandoff()?.successor).not.toBe(successor);
      f.require(glb.id);
      await act(async () => f.show(items, undefined, "provisional"));
    } else if (ending === "revoke read") {
      f.sources.dispose();
      await act(async () => f.show(items, undefined, "ordinary"));
    } else {
      await act(async () => f.step(2));
      expect(f.acknowledged).toHaveBeenCalledExactlyOnceWith(successor);
      await act(async () => f.loseRenderer());
      await act(async () => f.show(items, undefined, "ordinary"));
    }
    await act(async () => decode.resolve(original));
    expect(dispose).toHaveBeenCalledOnce();
    expect(f.scene.getObjectByName("retired hidden mesh")).toBeUndefined();
    expect(f.onReady).not.toHaveBeenCalled();
    expect(f.ordinaryReady).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledTimes(
      ending === "revoke read" || ending === "retire admitted renderer" ? 1 : 2,
    );
    expect(f.acknowledged).toHaveBeenCalledTimes(
      ending === "retire admitted renderer" ? 1 : 0,
    );
  } finally {
    await f.close();
  }
});

it.each([
  ["download", "unchanged URL"],
  ["decode", "unchanged URL"],
  ["download", "rotated URL"],
  ["decode", "rotated URL"],
] as const)(
  "adopts the same pending GLB at first staged enrollment during %s (%s)",
  async (phase, lease) => {
    const glb = model("same-file", 0);
    const items = [glb];
    const renewed = [{ ...glb, download_url: "/renamed-lease.glb" }];
    const incoming = lease === "rotated URL" ? renewed : items;
    const f = await fixture(incoming);
    const transfer = Promise.withResolvers<ArrayBuffer>();
    const decode =
      Promise.withResolvers<Awaited<ReturnType<GLTFLoader["parseAsync"]>>>();
    const original = f.parsed("original mesh");
    const dispose = vi.spyOn(
      (original.scene.children[0] as Mesh).geometry,
      "dispose",
    );
    const download = vi
      .mocked(downloadSceneFile)
      .mockReset()
      .mockReturnValue(transfer.promise);
    const acquire = vi.spyOn(f.sources, "acquire");
    const parse = vi
      .spyOn(GLTFLoader.prototype, "parseAsync")
      .mockReturnValueOnce(decode.promise)
      .mockImplementation(async () => f.parsed("redundant parse"));
    try {
      await act(async () => f.show(items, undefined, "ordinary"));
      expect(download).toHaveBeenCalledOnce();
      if (phase === "decode")
        await act(async () => transfer.resolve(new ArrayBuffer(8)));
      expect(parse).toHaveBeenCalledTimes(phase === "decode" ? 1 : 0);
      f.require(glb.id);
      f.changeRetry();
      await act(async () => f.show(incoming, undefined, "retained", items));
      // Sharing a network request is not enough: do not replace its sole
      // consumer, or dispose/reparse the bytes while the decode is in flight.
      expect({
        requests: download.mock.calls.length,
        consumers: acquire.mock.calls.length,
        parses: parse.mock.calls.length,
      }).toEqual({
        requests: 1,
        consumers: 1,
        parses: phase === "decode" ? 1 : 0,
      });
      f.setPaired(false);
      await act(async () => f.show(incoming, undefined, "retained", items));
      f.setPaired(true);
      await act(async () => f.show(incoming, undefined, "retained", items));
      if (phase === "download")
        await act(async () => transfer.resolve(new ArrayBuffer(8)));
      await act(async () => decode.resolve(original));
      expect(f.onReady).toHaveBeenCalledExactlyOnceWith(
        undefined,
        glb.id,
        expect.any(Object),
      );
      expect(f.onError).not.toHaveBeenCalled();
      expect(f.scene.getObjectByName("original mesh")).toBe(original.scene);
      await act(async () => f.show(renewed, undefined, "provisional"));
      await act(async () => f.show(renewed, undefined, "published"));
      expect(f.scene.getObjectByName("original mesh")).toBe(original.scene);
      expect(download.mock.calls.map(([url]) => url)).toEqual([
        glb.download_url,
      ]);
      expect(acquire).toHaveBeenCalledOnce();
      expect(parse).toHaveBeenCalledOnce();
      expect(dispose).not.toHaveBeenCalled();
      expect(f.ordinaryReady).toHaveBeenLastCalledWith(
        glb.id,
        expect.any(Object),
      );
    } finally {
      await f.close();
    }
  },
);

it.each(["renewed succeeds", "renewed also expires"] as const)(
  "waits for the initial GLB GET to expire before one current-lease GET (%s)",
  async (outcome) => {
    const glb = model("expires", 0);
    const renewed = { ...glb, download_url: "/expires-renewed.glb" };
    const latest = { ...glb, download_url: "/expires-latest.glb" };
    const heldResponse = Promise.withResolvers<Response>();
    const renewedResponse = Promise.withResolvers<Response>();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(heldResponse.promise)
      .mockReturnValueOnce(renewedResponse.promise);
    vi.stubGlobal("fetch", fetch);
    const actual = await vi.importActual<
      typeof import("@camera-path/scene-runtime/surface/model/download-scene-file")
    >("@camera-path/scene-runtime/surface/model/download-scene-file");
    vi.mocked(downloadSceneFile)
      .mockReset()
      .mockImplementation(actual.downloadSceneFile);
    const f = await fixture([renewed]);
    const acquire = vi.spyOn(f.sources, "acquire");
    const parse = vi
      .spyOn(GLTFLoader.prototype, "parseAsync")
      .mockResolvedValue(f.parsed("renewed mesh"));
    try {
      await act(async () => f.show([glb], undefined, "ordinary"));
      f.require(glb.id);
      f.changeRetry();
      await act(async () => f.show([renewed], undefined, "retained", [glb]));
      await act(async () => f.show([latest], undefined, "retained", [glb]));
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([glb.download_url]);
      expect(acquire).toHaveBeenCalledOnce();
      expect(parse).not.toHaveBeenCalled();
      expect(f.onReady).not.toHaveBeenCalled();
      await act(async () =>
        heldResponse.resolve(new Response(null, { status: 403 })),
      );
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        glb.download_url,
        latest.download_url,
      ]);
      expect(f.onError).not.toHaveBeenCalled();
      if (outcome === "renewed succeeds") {
        await act(async () =>
          renewedResponse.resolve(new Response(new ArrayBuffer(8))),
        );
        expect(f.onReady).toHaveBeenCalledExactlyOnceWith(
          undefined,
          glb.id,
          expect.any(Object),
        );
        expect(parse).toHaveBeenCalledOnce();
        expect(f.onError).not.toHaveBeenCalled();
      } else {
        await act(async () =>
          renewedResponse.resolve(new Response(null, { status: 403 })),
        );
        expect(f.onError).toHaveBeenCalledExactlyOnceWith(
          undefined,
          glb.id,
          new Error("Could not download the model (403)"),
        );
        expect(f.onReady).not.toHaveBeenCalled();
        expect(parse).not.toHaveBeenCalled();
      }
      expect(acquire).toHaveBeenCalledOnce();
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      await f.close();
    }
  },
);

it("keeps a genuine failure of an adopted GLB recoverable when pairing returns", async () => {
  const glb = model("adopted-failure", 0);
  const items = [glb];
  const f = await fixture(items);
  const transfer = Promise.withResolvers<ArrayBuffer>();
  const download = vi
    .mocked(downloadSceneFile)
    .mockReset()
    .mockReturnValue(transfer.promise);
  try {
    await act(async () => f.show(items, undefined, "ordinary"));
    f.require(glb.id);
    f.changeRetry();
    await act(async () => f.show(items, undefined, "retained"));
    f.setPaired(false);
    const error = new Error("adopted attempt failed");
    await act(async () => transfer.reject(error));
    expect(f.onError).not.toHaveBeenCalled();
    expect(f.onReady).not.toHaveBeenCalled();
    f.setPaired(true);
    await act(async () => f.show(items, undefined, "retained"));
    expect(f.onError).toHaveBeenCalledExactlyOnceWith(undefined, glb.id, error);
    expect(download).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});

it.each(["successor replacement", "model-read revocation"] as const)(
  "retires the adopted decoder on %s before the next commit",
  async (reason) => {
    const glb = model("adopted-decoder", 0);
    const items = [glb];
    const f = await fixture(items);
    const decode =
      Promise.withResolvers<Awaited<ReturnType<GLTFLoader["parseAsync"]>>>();
    const original = f.parsed("retired decode");
    const replacement = f.parsed("replacement decode");
    const dispose = vi.spyOn(
      (original.scene.children[0] as Mesh).geometry,
      "dispose",
    );
    const download = vi
      .mocked(downloadSceneFile)
      .mockReset()
      .mockResolvedValue(new ArrayBuffer(8));
    const parse = vi
      .spyOn(GLTFLoader.prototype, "parseAsync")
      .mockReturnValueOnce(decode.promise)
      .mockResolvedValue(replacement);
    try {
      await act(async () => f.show(items, undefined, "ordinary"));
      f.require(glb.id);
      f.changeRetry();
      await act(async () => f.show(items, undefined, "retained"));
      expect(parse).toHaveBeenCalledOnce();
      await act(async () => {
        if (reason === "successor replacement") f.replaceSuccessor();
        else f.sources.dispose();
        decode.resolve(original);
      });
      expect(dispose).toHaveBeenCalledOnce();
      expect(f.onReady).not.toHaveBeenCalled();
      expect(f.ordinaryReady).not.toHaveBeenCalled();
      expect(f.onError).not.toHaveBeenCalled();
      expect(f.scene.getObjectByName("retired decode")).toBeUndefined();
      if (reason === "successor replacement") {
        await act(async () => f.show(items, undefined, "provisional"));
        expect(f.scene.getObjectByName("replacement decode")).toBe(
          replacement.scene,
        );
        expect(f.onReady).toHaveBeenCalledExactlyOnceWith(
          undefined,
          glb.id,
          expect.any(Object),
        );
        expect(download).toHaveBeenCalledTimes(2);
        expect(parse).toHaveBeenCalledTimes(2);
      } else {
        expect(download).toHaveBeenCalledOnce();
        expect(parse).toHaveBeenCalledOnce();
      }
    } finally {
      await f.close();
    }
  },
);

it.each(["unversioned URL", "replacement file", "different retry"] as const)(
  "does not adopt a pending decode at first enrollment with a %s",
  async (change) => {
    const glb = {
      ...model("old-file", 0),
      ...(change === "unversioned URL" && { library_asset_file_id: null }),
    };
    const incoming = {
      ...glb,
      ...(change === "replacement file" && { library_asset_file_id: "other" }),
      download_url: "/different.glb",
    };
    const retry = change === "different retry" ? {} : undefined;
    const f = await fixture([incoming]);
    const decode =
      Promise.withResolvers<Awaited<ReturnType<GLTFLoader["parseAsync"]>>>();
    const fresh = Promise.withResolvers<ArrayBuffer>();
    const old = f.parsed("old decode"),
      next = f.parsed("incoming decode");
    const dispose = vi.spyOn(
      (old.scene.children[0] as Mesh).geometry,
      "dispose",
    );
    const download = vi
      .mocked(downloadSceneFile)
      .mockReset()
      .mockResolvedValueOnce(new ArrayBuffer(8))
      .mockReturnValueOnce(fresh.promise);
    const parse = vi
      .spyOn(GLTFLoader.prototype, "parseAsync")
      .mockReturnValueOnce(decode.promise)
      .mockResolvedValueOnce(next);
    try {
      await act(async () => f.show([glb], undefined, "ordinary"));
      expect(parse).toHaveBeenCalledOnce();
      f.require(glb.id);
      f.changeRetry(retry);
      await act(async () => f.show([incoming], retry, "provisional"));
      expect(download.mock.calls.map(([url]) => url)).toEqual([
        glb.download_url,
        incoming.download_url,
      ]);
      await act(async () => decode.resolve(old));
      expect(dispose).toHaveBeenCalledOnce();
      expect(f.scene.getObjectByName("old decode")).toBeUndefined();
      expect(f.onReady).not.toHaveBeenCalled();
      expect(f.ordinaryReady).not.toHaveBeenCalled();
      expect(f.onError).not.toHaveBeenCalled();
      await act(async () => fresh.resolve(new ArrayBuffer(8)));
      expect(f.onReady).toHaveBeenCalledExactlyOnceWith(
        retry,
        glb.id,
        expect.any(Object),
      );
      expect(f.scene.getObjectByName("incoming decode")).toBe(next.scene);
      expect(parse).toHaveBeenCalledTimes(2);
    } finally {
      await f.close();
    }
  },
);

it("does not promote a retired GLB rejection or decoded result into R1 before the new commit", async () => {
  const fail = model("fail", -1),
    decode = model("decode", 1),
    neighbor = model("neighbor", 2),
    items = [fail, decode, neighbor];
  const f = await fixture(items);
  const r0 = {},
    r1 = {};
  const expired = Promise.withResolvers<ArrayBuffer>();
  const heldParse =
    Promise.withResolvers<Awaited<ReturnType<GLTFLoader["parseAsync"]>>>();
  const freshFail = Promise.withResolvers<ArrayBuffer>();
  const freshDecode = Promise.withResolvers<ArrayBuffer>();
  const neighborR0 = Promise.withResolvers<ArrayBuffer>();
  const download = vi
    .mocked(downloadSceneFile)
    .mockReset()
    .mockReturnValueOnce(expired.promise)
    .mockResolvedValueOnce(new ArrayBuffer(7))
    .mockReturnValueOnce(neighborR0.promise)
    .mockReturnValueOnce(freshFail.promise)
    .mockReturnValueOnce(freshDecode.promise)
    .mockReturnValue(Promise.withResolvers<ArrayBuffer>().promise);
  const parse = vi
    .spyOn(GLTFLoader.prototype, "parseAsync")
    .mockImplementation((data) =>
      typeof data !== "string" && data.byteLength === 7
        ? heldParse.promise
        : Promise.resolve(f.parsed("fresh")),
    );
  try {
    f.require(fail.id, decode.id, neighbor.id);
    f.changeRetry(r0);
    await act(async () => f.show(items, r0, "provisional"));
    expect(download).toHaveBeenCalledTimes(3);
    expect(parse).toHaveBeenCalledOnce();
    const stale = f.parsed("stale");
    const dispose = vi.spyOn(
      (stale.scene.children[0] as Mesh).geometry,
      "dispose",
    );
    const neighborError = new Error("neighbor uses the shared retry");
    f.onError.mockImplementation((retry, id) => {
      if (retry !== r0 || id !== neighbor.id) return;
      f.changeRetry(r1);
      expired.reject(new Error("retired R0"));
      heldParse.resolve(stale);
    });
    // Let the real neighbor callback advance the store and resolve the held
    // R0 work, without committing R1 props to either producer yet.
    await act(async () => neighborR0.reject(neighborError));
    expect(f.onError).toHaveBeenCalledExactlyOnceWith(
      r0,
      neighbor.id,
      neighborError,
    );
    expect(f.onReady).not.toHaveBeenCalled();
    expect(f.scene.getObjectByName("stale")).toBeUndefined();
    expect(dispose).toHaveBeenCalledOnce();
    expect(f.ordinaryError).not.toHaveBeenCalled();
    expect(f.ordinaryReady).not.toHaveBeenCalled();
    await act(async () => f.show(items, r1, "provisional"));
    expect(f.onError).toHaveBeenCalledTimes(1);
    expect(f.onReady).not.toHaveBeenCalled();
    expect(
      f.onLoading.mock.calls.filter(([, id]) => id !== neighbor.id),
    ).toEqual([
      [r0, fail.id],
      [r0, decode.id],
      [r1, fail.id],
      [r1, decode.id],
    ]);
    const required = new Error("required R1");
    await act(async () => {
      freshFail.reject(required);
      freshDecode.resolve(new ArrayBuffer(8));
    });
    expect(f.onReady).toHaveBeenCalledExactlyOnceWith(
      r1,
      decode.id,
      expect.any(Object),
    );
    expect(f.onError.mock.calls).toEqual([
      [r0, neighbor.id, neighborError],
      [r1, fail.id, required],
    ]);
    expect(f.scene.getObjectByName("fresh")).toBeDefined();
  } finally {
    await f.close();
  }
});

it("retains the actual hidden GLB failure across a nonempty lease renewal and recovers on Show without reloading healthy owners", async () => {
  const red = { ...model("red", -1), visible: false },
    blue = model("blue", 1),
    items = [red, blue];
  const f = await fixture(items);
  const r0 = {},
    r1 = {};
  const pendingRed = Promise.withResolvers<ArrayBuffer>(),
    pendingBlue = Promise.withResolvers<ArrayBuffer>();
  const download = vi
    .mocked(downloadSceneFile)
    .mockReset()
    .mockReturnValueOnce(pendingBlue.promise)
    .mockReturnValueOnce(pendingRed.promise)
    .mockResolvedValue(new ArrayBuffer(8));
  let loaded = 0;
  const parse = vi
    .spyOn(GLTFLoader.prototype, "parseAsync")
    .mockImplementation(async () => f.parsed(`loaded-${++loaded}`));
  try {
    f.changeRetry(r0);
    f.require(blue.id);
    await act(async () => f.show(items, r0));
    expect(download.mock.calls.map(([url]) => url)).toEqual([
      blue.download_url,
    ]);
    f.require(red.id, blue.id);
    await act(async () => f.show(items, r0));
    expect(download.mock.calls.map(([url]) => url)).toEqual([
      blue.download_url,
      red.download_url,
    ]);
    f.require(blue.id);
    await act(async () => f.show(items, r0));
    const error = new Error("late GLB failure");
    await act(async () => {
      pendingRed.reject(error);
      pendingBlue.resolve(new ArrayBuffer(8));
    });
    expect(f.onError).not.toHaveBeenCalled();
    const blueOwner = f.scene.getObjectByName("loaded-1");
    expect(blueOwner).toBeDefined();
    const renewed = [
      { ...red, download_url: "/renewed-red.glb" },
      { ...blue, download_url: "/renewed-blue.glb" },
    ];
    await act(async () => f.show(renewed, r0));
    expect(f.onError).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledTimes(2);
    f.setPaired(false);
    f.require(red.id, blue.id);
    await act(async () => f.show(renewed, r0));
    expect(f.onError).not.toHaveBeenCalled();
    f.setPaired(true);
    await act(async () => f.show(renewed, r0));
    expect(f.onError).toHaveBeenCalledExactlyOnceWith(r0, red.id, error);
    f.changeRetry(r1);
    await act(async () => f.show(renewed, r1));
    expect(download.mock.calls.map(([url]) => url)).toEqual([
      blue.download_url,
      red.download_url,
      "/renewed-red.glb",
    ]);
    expect(parse).toHaveBeenCalledTimes(2);
    expect(f.scene.getObjectByName("loaded-1")).toBe(blueOwner);
    expect(f.onReady.mock.calls.filter(([, id]) => id === red.id)).toEqual([
      [r1, red.id, expect.any(Object)],
    ]);
    expect(f.onError).toHaveBeenCalledTimes(1);
    await act(async () => f.show(renewed, r1, "published"));
    expect(f.ordinaryReady.mock.calls.map(([id]) => id).sort()).toEqual([
      blue.id,
      red.id,
    ]);
    expect(download).toHaveBeenCalledTimes(3);
    expect(parse).toHaveBeenCalledTimes(2);
  } finally {
    await f.close();
  }
});

it("does not recover a GLB failure from a replaced file or continue a retired parse after removal", async () => {
  const red = { ...model("red", -1), visible: false };
  const r0 = {};
  const f = await fixture([red]);
  const failed = Promise.withResolvers<ArrayBuffer>();
  const delayed =
    Promise.withResolvers<Awaited<ReturnType<GLTFLoader["parseAsync"]>>>();
  const download = vi
    .mocked(downloadSceneFile)
    .mockReset()
    .mockReturnValueOnce(failed.promise)
    .mockResolvedValue(new ArrayBuffer(8));
  const parse = vi
    .spyOn(GLTFLoader.prototype, "parseAsync")
    .mockReturnValue(delayed.promise);
  try {
    f.changeRetry(r0);
    f.require(red.id);
    await act(async () => f.show([red], r0));
    f.require();
    await act(async () => f.show([red], r0));
    await act(async () => failed.reject(new Error("expired old file")));
    const replacement = {
      ...red,
      library_asset_file_id: "replacement",
      download_url: "/replacement.glb",
    };
    f.require(red.id);
    await act(async () => f.show([replacement], r0));
    expect(f.onError).not.toHaveBeenCalled();
    expect(download.mock.calls.map(([url]) => url)).toEqual([
      red.download_url,
      replacement.download_url,
    ]);
    expect(parse).toHaveBeenCalledOnce();
    await act(async () => f.show([], r0));
    const retired = f.parsed("retired replacement");
    const dispose = vi.spyOn(
      (retired.scene.children[0] as Mesh).geometry,
      "dispose",
    );
    await act(async () => delayed.resolve(retired));
    expect(dispose).toHaveBeenCalledOnce();
    expect(f.onError).not.toHaveBeenCalled();
    expect(f.onReady).not.toHaveBeenCalled();
    expect(f.scene.getObjectByName("retired replacement")).toBeUndefined();
  } finally {
    await f.close();
  }
});
