// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type PropsWithChildren } from "react";
import { expect, test, vi } from "vitest";
import { getListSceneObjectsQueryKey } from "@camera-path/api/client/generated/client";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import type { EditorSettingsAuth } from "@camera-path/api/identity/create-editor-settings-auth";
import { useProjectModelSources } from "./use-project-model-sources";

const session = vi.hoisted(() => ({ read: vi.fn(), subscribe: vi.fn() }));
vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ editorSettingsAuth: session }),
}));

test("same-document credential rotation, scene denial and project exit retire the exact scope", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  let current: EditorSettingsAuth = { kind: "editor", sessionId: "A" };
  let listener: (() => void) | undefined;
  session.read.mockImplementation(() => current);
  session.subscribe.mockImplementation((notify: () => void) => {
    listener = notify;
    return () => {
      listener = undefined;
    };
  });
  const setSession = (auth: EditorSettingsAuth) => {
    current = auth;
    listener?.();
  };
  const firstKey = getListSceneObjectsQueryKey("first");
  const secondKey = getListSceneObjectsQueryKey("second");
  const scene = { status: 200, data: [], headers: new Headers() };
  client.setQueryData(firstKey, scene);
  client.setQueryData(secondKey, scene);
  function Wrapper({ children }: PropsWithChildren) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  }
  const { result, rerender, unmount } = renderHook(
    ({ project }) => useProjectModelSources(project),
    {
      initialProps: { project: "first" },
      wrapper: Wrapper,
    },
  );
  const original = result.current!;
  expect(original).toBeTruthy();
  act(() => {
    setSession({ kind: "transition" });
    expect(original.signal.aborted).toBe(true);
    setSession({ kind: "editor", sessionId: "B" });
    setSession({ kind: "editor", sessionId: "A" });
  });
  expect(result.current).not.toBe(original);

  const renewed = result.current!;
  for (const status of [403, 503]) {
    await act(async () => {
      await expect(
        client.fetchQuery({
          queryKey: firstKey,
          queryFn: async () => {
            throw new ApiError("Fixture", status);
          },
        }),
      ).rejects.toMatchObject({ status });
    });
    expect(renewed.signal.aborted).toBe(true);
    expect(result.current).toBeNull();
    expect(client.getQueryData(firstKey)).toBe(scene);
  }
  act(() => {
    client.setQueryData(firstKey, scene);
  });
  const restored = result.current!;
  expect(restored).toBeTruthy();
  expect(restored).not.toBe(renewed);
  rerender({ project: "second" });
  expect(restored.signal.aborted).toBe(true);
  const alternate = result.current!;
  expect(alternate).toBeTruthy();
  expect(alternate).not.toBe(restored);
  unmount();
  expect(alternate.signal.aborted).toBe(true);
  client.clear();
});
