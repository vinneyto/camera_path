// @vitest-environment happy-dom
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import {
  forgetProjectRevision,
  rememberAnnouncedProjectRevision,
  rememberProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { useSceneModels } from "@camera-path/api/resources";
import {
  createEditorStore,
  EditorStoreProvider,
  ResourceScopeProvider,
} from "@camera-path/store";
import type { SceneObject } from "@camera-path/types/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useSceneObjectTransform } from "./use-scene-object-transform";

const original: SceneObject = {
  id: "object",
  parent_id: null,
  project_id: "transform-test",
  position: [0, 0, 0],
  quaternion: [0, 0, 0, 1],
  scale: [1, 2, 1],
  name: "Model",
  library_asset_id: "asset",
  library_asset_file_id: "main",
  format: "ply",
  download_url: "/model.ply",
  sort_order: 0,
  visible: true,
};
afterEach(() => {
  cleanup();
  forgetProjectRevision(original.project_id);
  vi.unstubAllGlobals();
});

async function setup() {
  let saved = original;
  let revision = 3;
  let complete: (response: Response) => void = () => {};
  const requests: { body: unknown; revision: string | null }[] = [];
  const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PATCH") {
      requests.push({
        body: JSON.parse(String(init.body)),
        revision: new Headers(init.headers).get("If-Match"),
      });
      return new Promise<Response>((resolve) => {
        complete = resolve;
      });
    }
    return new Response(JSON.stringify([saved]), {
      status: 200,
      headers: { ETag: `"${revision}"`, "Content-Type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>
      <ResourceScopeProvider projectId="transform-test">
        <EditorStoreProvider store={store}>
          <EditorActionsProvider actions={actions}>
            {children}
          </EditorActionsProvider>
        </EditorStoreProvider>
      </ResourceScopeProvider>
    </QueryClientProvider>
  );
  const hook = renderHook(
    () => ({
      interaction: useSceneObjectTransform(),
      models: useSceneModels(),
    }),
    { wrapper },
  );
  await waitFor(() => expect(hook.result.current.models.isSuccess).toBe(true));
  return {
    ...hook,
    requests,
    fetch,
    store,
    complete(success: boolean, readback?: SceneObject) {
      if (success) {
        const acknowledged = {
          ...original,
          ...(requests.at(-1)?.body as Partial<SceneObject>),
        };
        saved = readback ?? acknowledged;
        revision += 1;
        complete(
          new Response(JSON.stringify(acknowledged), {
            status: 200,
            headers: { ETag: '"4"', "Content-Type": "application/json" },
          }),
        );
      } else
        complete(
          new Response(JSON.stringify({ detail: "Cannot save" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          }),
        );
    },
  };
}

it("previews locally, saves once on release and waits for refreshed server data before removing the preview", async () => {
  const test = await setup();
  act(() => test.result.current.interaction.begin(original.id, original));
  for (const x of [1, 2, 3])
    act(() =>
      test.result.current.interaction.change(original.id, {
        ...original,
        position: [x, 4, 5],
      }),
    );
  expect(test.requests).toHaveLength(0);
  expect(test.result.current.interaction.preview?.transform.position).toEqual([
    3, 4, 5,
  ]);
  expect(test.store.getState().tool.activeTool).toBe("object-transform");
  const final = {
    ...original,
    position: [3, 4, 5] as [number, number, number],
  };
  act(() => {
    test.result.current.interaction.commit(original.id, final);
    test.result.current.interaction.commit(original.id, final);
  });
  await waitFor(() => expect(test.requests).toHaveLength(1));
  expect(test.requests[0]).toEqual({
    body: { position: [3, 4, 5], quaternion: [0, 0, 0, 1] },
    revision: expect.stringMatching(/^"\d+"$/),
  });
  expect(test.result.current.interaction.pending).toBe(true);
  expect(test.result.current.interaction.preview).not.toBeNull();
  await act(async () => test.complete(true));
  await waitFor(() =>
    expect(test.result.current.interaction.preview).toBeNull(),
  );
  expect(test.result.current.models.data?.data[0].position).toEqual([3, 4, 5]);
  expect(test.result.current.interaction.pending).toBe(false);
});

it("saves the promoted TRS group's exact basis without writing any TRS fields", async () => {
  const test = await setup();
  const group = { ...original, group: true, local_matrix: null };
  const matrix = [0, 2, 0, 0, -0.5, 0.125, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  act(() => test.result.current.interaction.begin(group.id, group));
  act(() =>
    test.result.current.interaction.commit(group.id, {
      ...group,
      local_matrix: matrix,
    }),
  );
  await waitFor(() =>
    expect(test.requests).toEqual([
      { body: { local_matrix: matrix }, revision: '"3"' },
    ]),
  );
  await act(async () => test.complete(true));
  await waitFor(() =>
    expect(test.result.current.interaction.pending).toBe(false),
  );
  expect(test.result.current.models.data?.data[0].local_matrix).toEqual(matrix);
});

it("sends affine-only PATCH data and pins If-Match to the displayed basis", async () => {
  const test = await setup();
  const before = {
    ...original,
    local_matrix: [1, -0, 0, 0, 0.4, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  };
  const after = {
    ...before,
    local_matrix: [...before.local_matrix.slice(0, 12), 1.5, 2, 3, 1],
  };
  act(() => test.result.current.interaction.begin(original.id, before));
  act(() => test.result.current.interaction.commit(original.id, after));
  await waitFor(() =>
    expect(test.requests).toEqual([
      { body: { local_matrix: after.local_matrix }, revision: '"3"' },
    ]),
  );
  await act(async () => test.complete(true));
  await waitFor(() =>
    expect(test.result.current.interaction.pending).toBe(false),
  );
  act(() => test.result.current.interaction.begin(original.id, after));
  rememberAnnouncedProjectRevision(original.project_id, 5);
  act(() => test.result.current.interaction.commit(original.id, before));
  await waitFor(() =>
    expect(test.result.current.interaction.error?.message).toContain(
      "revision changed",
    ),
  );
  expect(test.requests).toHaveLength(1);
  expect(test.result.current.interaction.preview).toBeNull();
});

it("keeps a promoted TRS drag bound to the displayed basis when another project read advances", async () => {
  const test = await setup();
  const group = { ...original, group: true, local_matrix: null };
  const rotated = {
    ...group,
    local_matrix: [0, 2, 0, 0, -0.5, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  };
  act(() => test.result.current.interaction.begin(group.id, group));
  rememberProjectRevision(group.project_id, 4);
  act(() => test.result.current.interaction.commit(group.id, rotated));
  await waitFor(() =>
    expect(test.result.current.interaction.error?.message).toContain(
      "revision changed",
    ),
  );
  expect(test.requests).toEqual([]);
  expect(test.result.current.interaction.preview).toBeNull();
});

it("rolls back the preview on a failed save and exposes the error", async () => {
  const test = await setup();
  act(() => test.result.current.interaction.begin(original.id, original));
  act(() =>
    test.result.current.interaction.commit(original.id, {
      ...original,
      position: [3, 4, 5],
    }),
  );
  await waitFor(() => expect(test.requests).toHaveLength(1));
  await act(async () => test.complete(false));
  await waitFor(() =>
    expect(test.result.current.interaction.preview).toBeNull(),
  );
  expect(test.result.current.models.data?.data[0].position).toEqual(
    original.position,
  );
  expect(test.result.current.interaction.error?.message).toBe("Cannot save");
  expect(test.store.getState().tool.activeTool).toBeNull();
});

it("cancels without sending a mutation and releases the tool lock on unmount", async () => {
  const test = await setup();
  act(() => test.result.current.interaction.begin(original.id, original));
  act(() => test.result.current.interaction.cancel(original.id));
  expect(test.result.current.interaction.preview).toBeNull();
  expect(test.requests).toHaveLength(0);
  act(() => test.result.current.interaction.begin(original.id, original));
  test.unmount();
  expect(test.store.getState().tool.activeTool).toBeNull();
});

it("keeps native callbacks from committing a reviewed draft, then saves scale with the reviewed revision", async () => {
  const test = await setup();
  const changed: SceneObject = {
    ...original,
    position: [3, 4, 5],
    scale: [2, 4, 6],
  };
  const getDraft = test.result.current.interaction.beginReviewed;
  let draft!: ReturnType<typeof getDraft>;
  act(() => {
    draft = getDraft(original.id, original);
    draft.change(changed);
  });
  act(() => test.result.current.interaction.commit(original.id, original));
  expect(test.requests).toHaveLength(0);
  expect(test.result.current.interaction.preview?.transform).toEqual(changed);
  const assertCurrent = vi.fn();
  let done!: ReturnType<typeof draft.commit>;
  act(() => {
    done = draft.commit(changed, {
      revision: 3,
      expected: changed,
      assertCurrent,
    });
  });
  await waitFor(() =>
    expect(test.requests).toEqual([
      {
        body: {
          position: changed.position,
          quaternion: changed.quaternion,
          scale: changed.scale,
        },
        revision: '"3"',
      },
    ]),
  );
  expect(assertCurrent).toHaveBeenCalledOnce();
  await act(async () => {
    test.complete(true);
    await expect(done).resolves.toMatchObject({ status: 200, data: changed });
  });
  expect(test.result.current.models.data?.data).toEqual([changed]);
});

it("does not dispatch a reviewed write after observing a newer revision or losing the owner", async () => {
  const test = await setup();
  for (const [message, assertCurrent] of [
    [
      "disconnected",
      () => {
        throw new Error("disconnected");
      },
    ],
    [
      "revision changed",
      () => rememberAnnouncedProjectRevision(original.project_id, 4),
    ],
  ] as const) {
    await act(async () => {
      const draft = test.result.current.interaction.beginReviewed(
        original.id,
        original,
      );
      await expect(
        draft.commit(original, {
          revision: 3,
          expected: original,
          assertCurrent,
        }),
      ).rejects.toThrow(message);
    });
    expect(test.requests).toHaveLength(0);
    expect(test.result.current.interaction.preview).toBeNull();
  }
});

it("hides a revoked reviewed preview while letting its accepted write reconcile", async () => {
  const test = await setup();
  const changed: SceneObject = { ...original, position: [3, 4, 5] };
  let draft!: ReturnType<typeof test.result.current.interaction.beginReviewed>;
  let done!: Promise<unknown>;
  act(() => {
    draft = test.result.current.interaction.beginReviewed(
      original.id,
      original,
    );
    done = draft.commit(changed, {
      revision: 3,
      expected: changed,
      assertCurrent() {},
    });
  });
  await waitFor(() => expect(test.requests).toHaveLength(1));
  act(() => draft.cancel());
  expect(test.result.current.interaction.preview).toBeNull();
  expect(test.result.current.interaction.pending).toBe(true);
  expect(test.result.current.models.data?.data).toEqual([original]);
  await act(async () => {
    test.complete(true);
    await done;
  });
  expect(test.requests).toHaveLength(1);
  expect(test.result.current.interaction.preview).toBeNull();
  expect(test.result.current.models.data?.data).toEqual([changed]);
});

it("reports accepted but unverifiable when readback no longer has the reviewed transform", async () => {
  const test = await setup();
  const changed: SceneObject = { ...original, position: [3, 4, 5] };
  let done!: Promise<unknown>;
  act(() => {
    const draft = test.result.current.interaction.beginReviewed(
      original.id,
      original,
    );
    done = draft.commit(changed, {
      revision: 3,
      expected: changed,
      assertCurrent() {},
    });
  });
  const rejection = expect(done).rejects.toThrow(
    /accepted.*could not be verified/,
  );
  await waitFor(() => expect(test.requests).toHaveLength(1));
  await act(async () => {
    test.complete(true, original);
    await rejection;
  });
  expect(test.requests).toHaveLength(1);
  expect(test.result.current.interaction.preview).toBeNull();
  expect(test.result.current.models.data?.data).toEqual([original]);
});
