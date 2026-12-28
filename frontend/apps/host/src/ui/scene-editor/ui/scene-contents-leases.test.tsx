// @vitest-environment happy-dom
import {
  EditorActionsProvider,
  createEditorActions,
} from "@camera-path/actions";
import {
  getGetProjectQueryKey,
  getListSceneObjectsQueryKey,
  type getProjectResponseSuccess,
  type listSceneObjectsResponseSuccess,
} from "@camera-path/api/client/generated/client";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { ViewportProvider } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { SlotProvider } from "@camera-path/slots";
import { ResourceScopeProvider, createEditorStore } from "@camera-path/store";
import { EditorStoreProvider } from "@camera-path/store/store-provider";
import { createUserSettingsStore } from "@camera-path/store/user-settings-store";
import { UserSettingsStoreProvider } from "@camera-path/store/user-settings-store-provider";
import type {
  PendingCommentSceneDiffs,
  SceneObject,
  ViewportAppearance,
} from "@camera-path/types/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SceneContents } from "./scene-contents";

// Only the graphics boundary is stubbed. SceneContents, canonical resource
// observers, discovery, authority, presentation and render-list actions are real.
vi.mock("@react-three/fiber", async (load) => {
  const { PerspectiveCamera } = await import("three");
  const state = {
    gl: {
      domElement: document.createElement("canvas"),
      getContext: () => ({ isContextLost: () => false }),
    },
    camera: new PerspectiveCamera(),
  };
  return {
    ...(await load<typeof import("@react-three/fiber")>()),
    useThree: (select: (s: typeof state) => unknown) => select(state),
    useFrame: () => {},
  };
});
vi.mock("@camera-path/scene-runtime/surface", () => ({
  useGaussianRenderingBackend: () => null,
  SceneSurfaceProvider: ({ children }: React.PropsWithChildren) => children,
}));
vi.mock("@camera-path/scene-runtime/viewport/scene-frame-capture", () => ({
  SceneFrameCapture: () => null,
}));
vi.mock("./scene-hover-effect", () => ({ SceneHoverEffect: () => null }));
vi.mock("./scene-select-effect", () => ({ SceneSelectEffect: () => null }));

const session = { user_id: "editor", username: "editor" };
const id = "lease-project";
const otherId = "other-project";
const shape: SceneObject = {
  project_id: id,
  id: "model",
  name: "saved model",
  sort_order: 0,
  library_asset_id: "asset",
  library_asset_file_id: "file",
  format: "glb",
  parent_id: null,
  position: [0, 0, 0],
  quaternion: [0, 0, 0, 1],
  scale: [1, 1, 1],
  visible: true,
  download_url: "/lease-old",
};
const light: SceneObject = {
  ...shape,
  id: "light",
  sort_order: 1,
  library_asset_id: null,
  library_asset_file_id: null,
  format: null,
  download_url: null,
  light: { type: "point", color: "#ffffff", intensity: 1, cast_shadow: false },
};
const discovery: PendingCommentSceneDiffs = {
  scene_revision: 7,
  protected_object_ids: [],
  proposals: [
    {
      state: "draft",
      pin_id: "pin",
      pin_ids: ["pin"],
      proposal_id: "proposal",
      revision: 1,
      receipt: null,
      operations: [
        { op: "set_viewport_background", changes: { light: "#ff0000" } },
      ],
    },
  ],
};

function RenderProbe() {
  const { renderObjects, reviewAfter } = useSceneServices();
  const object = renderObjects?.find(({ id }) => id === shape.id);
  return (
    <output
      data-file={object?.library_asset_file_id}
      data-preview={reviewAfter?.appearance?.background?.light}
    >
      {object?.download_url}
    </output>
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  ["default", "revision", undefined],
  ["custom", "revision", { background: { light: "#d8c8b7" } }],
  ["custom", "file", { vignette: { enabled: true } }],
  ["custom", "session", { background: { dark: "#39302b" } }],
  ["custom", "project", { background: { light: "#d8c8b7" } }],
] as const)(
  "renews the %s scene lease without republishing, then fences a changed %s owner",
  async (_, ending, appearance) => {
    const store = createEditorStore();
    const actions = createEditorActions(store);
    const settings = createUserSettingsStore();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const features = [{ project: { scene: [RenderProbe] } }];
    // Sample the renderer's query-driven update before the review actions have
    // sampled that same read via their imperative canonical check or discovery.
    let holdReviewSync = false;
    const connect = actions.connectSceneReview;
    vi.spyOn(actions, "connectSceneReview").mockImplementation((...args) => {
      const lease = connect(...args);
      return {
        ...lease,
        checkCanonical: () => {
          if (!holdReviewSync) lease.checkCanonical();
        },
      };
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string) => {
        if (
          !holdReviewSync &&
          path === `/api/v1/projects/${id}/comment-scene-diffs`
        )
          return Promise.resolve(Response.json(discovery));
        return new Promise(() => {});
      }),
    );
    function putScene(object: SceneObject, revision = 7) {
      client.setQueryData<listSceneObjectsResponseSuccess>(
        getListSceneObjectsQueryKey(object.project_id),
        {
          status: 200,
          headers: new Headers({ ETag: `"${revision}"` }),
          data: [object, { ...light, project_id: object.project_id }],
        },
      );
    }
    function putProject(
      project: string,
      value: ViewportAppearance | undefined,
    ) {
      client.setQueryData<getProjectResponseSuccess>(
        getGetProjectQueryKey(project),
        {
          status: 200,
          headers: new Headers({ ETag: '"7"' }),
          data: {
            id: project,
            revision: 7,
            name: "Project",
            anchor_count: 0,
            segment_count: 0,
            viewport_appearance: value,
          },
        },
      );
    }
    function tree(project: string) {
      return (
        <QueryClientProvider client={client}>
          <AuthProvider>
            <ResourceScopeProvider projectId={project}>
              <EditorStoreProvider store={store}>
                <UserSettingsStoreProvider store={settings}>
                  <EditorActionsProvider actions={actions}>
                    <SlotProvider features={features}>
                      <ViewportProvider>
                        <SceneContents background={[0, 0, 0, 1]} dark={false} />
                      </ViewportProvider>
                    </SlotProvider>
                  </EditorActionsProvider>
                </UserSettingsStoreProvider>
              </EditorStoreProvider>
            </ResourceScopeProvider>
          </AuthProvider>
        </QueryClientProvider>
      );
    }
    client.setQueryData(editorSessionQueryKey, session);
    putProject(id, appearance);
    putScene(shape);
    const mounted = render(tree(id));
    try {
      const output = screen.getByRole("status");
      await waitFor(() => expect(output.dataset.preview).toBe("#ff0000"));
      expect(output.textContent).toBe("/lease-old");
      const preview = store.getState().pendingScenePreview!.presentation;
      const editor = actions.getSceneReviewEditor(id)!;
      const fresh = { ...shape, download_url: "/lease-fresh" };
      holdReviewSync = true;
      act(() => putScene(fresh));
      expect(
        actions.readPendingSceneRenderObjects(preview)[0]?.download_url,
      ).toBe("/lease-old");
      await waitFor(() => expect(output.textContent).toBe("/lease-fresh"));
      expect(screen.getByRole("status")).toBe(output);
      expect(store.getState().pendingScenePreview?.presentation).toBe(preview);
      expect(preview.objects[0]?.download_url).toBe("/lease-old");
      expect(output.dataset.file).toBe("file");

      holdReviewSync = false;
      act(() => {
        if (ending === "revision")
          putScene({ ...fresh, download_url: "/other-revision" }, 8);
        if (ending === "file")
          putScene({
            ...fresh,
            library_asset_file_id: "replacement",
            download_url: "/other-file",
          });
        if (ending === "session")
          client.setQueryData(editorSessionQueryKey, null);
        if (ending === "project") {
          putProject(otherId, undefined);
          putScene({
            ...fresh,
            project_id: otherId,
            download_url: "/other-project",
          });
        }
      });
      if (ending === "project") mounted.rerender(tree(otherId));
      await waitFor(() => expect(output.dataset.preview).toBeUndefined());
      if (ending === "session" || ending === "project")
        expect(editor.signal.aborted).toBe(true);
      if (ending === "revision" || ending === "file" || ending === "project")
        expect(output.textContent).toBe(`/other-${ending}`);
      if (ending === "file") expect(output.dataset.file).toBe("replacement");
      expect(actions.readPendingSceneRenderObjects(preview)).toBe(
        preview.objects,
      );
    } finally {
      mounted.unmount();
      client.clear();
    }
  },
);
