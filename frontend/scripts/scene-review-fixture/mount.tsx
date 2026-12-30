import { createRoot } from "react-dom/client";
import { useLayoutEffect } from "react";
import { useThree } from "@react-three/fiber";
import type { Object3D } from "three";
import {
  useQueryClient,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { useEditorActions } from "@camera-path/actions";
import { useCommentPinMutation } from "@camera-path/actions/mutations/comment-pins/use-comment-pin-mutation";
import { useSubmitCommentThreadMessage } from "@camera-path/actions/mutations/comment-pins/use-submit-comment-thread-message";
import {
  getListSceneObjectsQueryKey,
  type listSceneObjectsResponseSuccess,
} from "@camera-path/api/client/generated/client";
import { rememberProjectRevision } from "@camera-path/api/client/orval-fetch";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { projectKeys } from "@camera-path/api/project/project-keys";
import { DesktopCommentOverlay } from "@camera-path/feature-anchors/desktop/desktop-comment-overlay";
import { CameraViewScene } from "@camera-path/feature-camera-view/scene/scene";
import { SceneModels } from "@camera-path/feature-scene-models/scene/scene";
import { SceneSkybox } from "@camera-path/feature-scene-models/scene/scene-skybox";
import { useOptionalRenderPipeline } from "@camera-path/render-pipeline";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { useSceneContextMenu } from "@camera-path/scene-runtime/viewport/use-scene-context-menu";
import { SlotProvider } from "@camera-path/slots";
import { useEditorStoreApi } from "@camera-path/store/store-provider";
import { createUserSettingsStore } from "@camera-path/store/user-settings-store";
import { UserSettingsStoreProvider } from "@camera-path/store/user-settings-store-provider";
import type { SceneReviewIntent } from "@camera-path/store/editor-store";
import type {
  CommentPin,
  CommentThread,
  SceneObject,
} from "@camera-path/types/api";
import { ContextMenuProvider } from "@camera-path/ui-kit/context-menu-provider";
import { ThemeProvider } from "@camera-path/ui-kit/theme/theme-provider";
import { ProjectProviders } from "@host/providers/project-providers";
import { SceneViewport } from "@host/ui/scene-editor/ui/scene-viewport";
import { SceneWebGpuViewport } from "@host/ui/scene-editor/ui/scene-webgpu-viewport";

const projectId = "scene-review-fixture";
const client = new QueryClient({
  defaultOptions: { queries: { staleTime: Infinity, retry: false } },
});
const sceneKey = getListSceneObjectsQueryKey(projectId);
const header = new Headers({ ETag: '"7"' });
const pin: CommentPin = {
  id: "pin-a",
  position: [0, 0, 0],
  text: "Saved fixture note",
  scene_object_id: "cube",
  status: "not_in_progress",
};
const selection = { kind: "comment", id: pin.id } as const;
const thread: CommentThread = { pin, messages: [] };
const panorama = document.createElement("canvas");
panorama.width = 32;
panorama.height = 16;
const ctx = panorama.getContext("2d")!;
ctx.fillStyle = "#1ca0cc";
ctx.fillRect(0, 0, 32, 16);
const instance: SceneObject = {
  id: "cube",
  project_id: projectId,
  name: "Fixture cube",
  parent_id: null,
  position: [0, 0, 0],
  quaternion: [0, 0, 0, 1],
  scale: [1, 1, 1],
  sort_order: 0,
  visible: true,
  format: null,
  download_url: null,
  library_asset_id: null,
  library_asset_file_id: null,
  primitive: '{"type":"cube","color":"#ce4841"}',
};
const objects: SceneObject[] = [
  instance,
  {
    ...instance,
    id: "light",
    name: "fixture-sun",
    primitive: null,
    light: {
      type: "directional",
      color: "#ffffff",
      intensity: 3,
      direction: [-1, -2, -1],
      cast_shadow: true,
    },
  },
  {
    ...instance,
    id: "sky",
    name: "Fixture skybox",
    primitive: null,
    skybox: true,
    download_url: panorama.toDataURL("image/png"),
  },
];
const base = { objects, etag: header.get("ETag")! };
client.setQueryData(sceneKey, { data: objects, status: 200, headers: header });
client.setQueryData(editorSessionQueryKey, {
  session_id: "fixture-review-session",
  user_id: "fixture-editor",
  username: "fixture-editor",
});
client.setQueryData(projectKeys.commentPins(projectId), {
  data: [pin],
  status: 200,
  headers: header,
});
client.setQueryData(projectKeys.commentThread(projectId, pin.id), {
  data: thread,
  status: 200,
  headers: header,
});
rememberProjectRevision(projectId, 7);

type Probe = {
  readFrame: () => unknown;
  readReview: () => unknown;
  start: () => void;
  sameTurn: () => Promise<string[]>;
  openMenu: () => void;
  loseWebGl: () => boolean;
  records: string[];
};
const probe = { records: [] } as unknown as Probe;
Object.assign(window, { sceneReviewFixture: probe });

function RendererProbe() {
  const { scene, camera, gl } = useThree();
  const rendererBackend = useOptionalRenderPipeline()?.renderer.backend;
  const { surfaceBounds, renderedSurfaceBounds, orbitTarget } =
    useSceneServices();
  useLayoutEffect(() => {
    probe.loseWebGl = () => {
      const lose = gl.getContext().getExtension("WEBGL_lose_context");
      lose?.loseContext();
      return !!lose;
    };
    probe.readFrame = () => {
      let cube: Object3D | undefined;
      let defaultLight = false;
      scene.traverse((child) => {
        if (child.userData.sceneObjectID === "cube") cube = child;
        if ("isAmbientLight" in child && !child.name) defaultLight = true;
      });
      return {
        cube: cube?.uuid,
        backend: rendererBackend
          ? "isWebGPUBackend" in rendererBackend &&
            rendererBackend.isWebGPUBackend === true
            ? "webgpu"
            : "webgl-fallback"
          : "webgl",
        cubeX: cube?.matrix.elements[12],
        sun: Boolean(scene.getObjectByName("fixture-sun")),
        defaultLight,
        sky: !!scene.background && "isTexture" in scene.background,
        canonicalX: surfaceBounds.cube?.center[0],
        shadowX: renderedSurfaceBounds?.cube?.center[0],
        camera: [...camera.position.toArray(), ...camera.quaternion.toArray()],
        projection: camera.projectionMatrix.toArray(),
        orbitTarget,
      };
    };
  }, [
    scene,
    camera,
    gl,
    rendererBackend,
    surfaceBounds,
    renderedSurfaceBounds,
    orbitTarget,
  ]);
  return null;
}

function ControlsProbe() {
  const actions = useEditorActions();
  const store = useEditorStoreApi();
  const query = useQueryClient();
  const menu = useSceneContextMenu({
    items: [{ id: "edit", label: "Fixture edit" }],
    onSelect: () => edit.mutate({ kind: "delete", id: pin.id }),
  });
  const edit = useCommentPinMutation();
  const message = useSubmitCommentThreadMessage();
  useLayoutEffect(() => {
    actions.selectDesktopComment(selection);
  }, [actions]);
  useLayoutEffect(() => {
    function review() {
      return actions.beginSceneReview(projectId, "desktop", selection);
    }
    function formSubmit() {
      document
        .querySelector("aside form")!
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
    }
    async function held(intent: SceneReviewIntent) {
      try {
        const response = await fetch("./held-asset", { signal: intent.signal });
        if (!response.ok) throw new Error("fixture asset unavailable");
        const bitmap = await createImageBitmap(await response.blob());
        bitmap.close();
        const ok = actions.provideSceneReview(intent, base, [
          { ...instance, position: [1.5, 0, 0] },
        ]);
        probe.records.push(ok ? "published" : "stale");
      } catch (error) {
        probe.records.push(intent.signal.aborted ? "aborted" : String(error));
      }
    }
    probe.readReview = () => {
      const review = store.getState().sceneReview;
      const cached =
        query.getQueryData<listSceneObjectsResponseSuccess>(sceneKey);
      return {
        active: Boolean(review),
        after: Boolean(review?.after),
        rendered: review?.rendered,
        ids: cached?.data.map(({ id }) => id),
        etag: cached?.headers.get("ETag"),
        x: cached?.data[0]?.position[0],
      };
    };
    probe.openMenu = () => menu.openAt({ x: 340, y: 12 });
    probe.start = () => {
      const intent = review();
      if (!intent) throw new Error("fixture review lease unavailable");
      formSubmit(); // Same stack as begin(), before the UI can change.
      probe.openMenu();
      void held(intent);
    };
    probe.sameTurn = async () => {
      const queued = message.submit({
        kind: "append",
        pinId: pin.id,
        body: { text: "queued", client_message_id: crypto.randomUUID() },
      });
      const intent = review();
      if (!intent) throw new Error("fixture review lease unavailable");
      const blocked = edit.mutateAsync({
        kind: "update",
        id: pin.id,
        text: "blocked",
      });
      actions.endSceneReview(intent);
      formSubmit();
      return Promise.all(
        [queued, blocked].map((attempt) =>
          attempt.then(
            () => "sent",
            (error: Error) => error.constructor.name,
          ),
        ),
      );
    };
  }, [actions, store, query, menu, edit, message]);
  return null;
}

const settings = createUserSettingsStore();
const Viewport = location.search.includes("webgpu")
  ? SceneWebGpuViewport
  : SceneViewport;
createRoot(document.getElementById("fixture")!).render(
  <QueryClientProvider client={client}>
    <AuthProvider>
      <ThemeProvider>
        <UserSettingsStoreProvider store={settings}>
          <ProjectProviders projectId={projectId}>
            <SlotProvider
              features={[
                {
                  project: {
                    scene: [
                      SceneSkybox,
                      SceneModels,
                      CameraViewScene,
                      RendererProbe,
                    ],
                    sceneOverlay: [DesktopCommentOverlay, ControlsProbe],
                  },
                },
              ]}
            >
              <ContextMenuProvider>
                <Viewport bottomOverlayHeight={0} />
              </ContextMenuProvider>
            </SlotProvider>
          </ProjectProviders>
        </UserSettingsStoreProvider>
      </ThemeProvider>
    </AuthProvider>
  </QueryClientProvider>,
);
