// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PropsWithChildren } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  forgetProjectRevision,
  rememberProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { projectKeys } from "@camera-path/api/project/project-keys";
import { createEditorStore, ResourceScopeProvider } from "@camera-path/store";
import { EditorActionsProvider } from "../../actions-provider";
import { createEditorActions } from "../../create-editor-actions";
import { useConvertSceneMarker } from "./use-convert-scene-marker";

const project = "marker-project";
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  forgetProjectRevision(project);
});

it.each([200, 409, "lost"] as const)(
  "keeps the reviewed revision and reconciles both resource lists after %s",
  async (status) => {
    const client = new QueryClient({
      defaultOptions: { mutations: { retry: 2 } },
    });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const fetch = vi.fn(async () => {
      if (status === "lost") throw new TypeError("Network response lost");
      return status === 200
        ? Response.json(
            { marker_id: "m", destination: "anchor", applied_revision: 3 },
            { headers: { ETag: '"3"' } },
          )
        : Response.json(
            { detail: "expected revision 2, current revision is 4" },
            { status },
          );
    });
    vi.stubGlobal("fetch", fetch);
    rememberProjectRevision(project, 4);
    const actions = createEditorActions(createEditorStore());
    const { result } = renderHook(useConvertSceneMarker, {
      wrapper: ({ children }: PropsWithChildren) => (
        <QueryClientProvider client={client}>
          <ResourceScopeProvider projectId={project}>
            <EditorActionsProvider actions={actions}>
              {children}
            </EditorActionsProvider>
          </ResourceScopeProvider>
        </QueryClientProvider>
      ),
    });
    const request = {
      destination: "anchor",
      marker_id: "m",
      client_conversion_id: "549af9b4-a8fd-43ab-9c2c-dfbc7a8706a7",
      lift: 1.25,
    } as const;
    await act(async () => {
      await result.current
        .mutateAsync({ request, revision: '"2"', sourcePosition: [1, 2, 3] })
        .catch(() => undefined);
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const calls = fetch.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0][0]).toBe(`${projectKeys.commentPins(project)[0]}/convert`);
    expect(new Headers(calls[0][1].headers).get("If-Match")).toBe('"2"');
    expect(JSON.parse(String(calls[0][1].body))).toEqual(request);
    for (const queryKey of [
      projectKeys.anchors(project),
      projectKeys.commentPins(project),
      projectKeys.commentThread(project, "m"),
      projectKeys.detail(project),
    ]) {
      expect(invalidate).toHaveBeenCalledWith({ queryKey });
    }
    client.clear();
  },
);

it("rechecks a reviewed conversion before sending its fixed revision", async () => {
  const client = new QueryClient();
  const fetch = vi.fn(async () => Response.json({}));
  vi.stubGlobal("fetch", fetch);
  const actions = createEditorActions(createEditorStore());
  const { result } = renderHook(useConvertSceneMarker, {
    wrapper: ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>
        <ResourceScopeProvider projectId={project}>
          <EditorActionsProvider actions={actions}>
            {children}
          </EditorActionsProvider>
        </ResourceScopeProvider>
      </QueryClientProvider>
    ),
  });
  await act(async () => {
    await expect(
      result.current.mutateAsync({
        request: {
          marker_id: "m",
          destination: "anchor",
          client_conversion_id: "id",
          lift: 1.25,
        },
        sourcePosition: [1, 2, 3],
        revision: '"2"',
        assertCurrent() {
          throw new Error("Review expired before dispatch");
        },
      }),
    ).rejects.toThrow("Review expired before dispatch");
  });
  expect(fetch).not.toHaveBeenCalled();
  client.clear();
});
