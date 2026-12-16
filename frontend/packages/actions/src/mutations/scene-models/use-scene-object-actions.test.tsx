// @vitest-environment happy-dom
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { rememberProjectRevision } from "@camera-path/api/client/orval-fetch";
import {
  createEditorStore,
  EditorStoreProvider,
  ResourceScopeProvider,
} from "@camera-path/store";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useSceneObjectActions } from "./use-scene-object-actions";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([false, true])(
  "auto-selects a new light only if selection is unchanged (opened comment: %s)",
  async (openComment) => {
    const pending = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method !== "POST") throw new Error("Unexpected request");
        started.resolve();
        return pending.promise;
      }),
    );
    const store = createEditorStore();
    const actions = createEditorActions(store);
    const client = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    rememberProjectRevision("light-test", 1);
    const { result } = renderHook(() => useSceneObjectActions(), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>
          <ResourceScopeProvider projectId="light-test">
            <EditorStoreProvider store={store}>
              <EditorActionsProvider actions={actions}>
                {children}
              </EditorActionsProvider>
            </EditorStoreProvider>
          </ResourceScopeProvider>
        </QueryClientProvider>
      ),
    });
    actions.selectObject({ id: "mesh" });
    await act(async () => {
      const request = result.current.mutateAsync({
        type: "add-light",
        light: { type: "ambient", color: "#ffffff", intensity: 1 },
      });
      await started.promise;
      if (openComment)
        actions.selectSceneTarget({ target: { kind: "comment", id: "A" } });
      pending.resolve(
        Response.json(
          { id: "light" },
          { status: 201, headers: { ETag: '"2"' } },
        ),
      );
      await request;
    });
    expect(store.getState().sceneInteraction.selectedTarget).toEqual(
      openComment
        ? { kind: "comment", id: "A" }
        : { kind: "object", id: "light" },
    );
  },
);
