// @vitest-environment happy-dom
import { createEditorStore, EditorStoreProvider } from "@camera-path/store";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEditorActions } from "./create-editor-actions";
import {
  SceneWriteRetiredError,
  useSceneWriteMutation,
} from "./use-scene-write-mutation";

afterEach(cleanup);

function fixture() {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const client = new QueryClient();
  const pin = { kind: "comment", id: "pin-a" } as const;
  actions.connectSceneReview("p", () => null);
  actions.selectDesktopComment(pin);
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <EditorStoreProvider store={store}>{children}</EditorStoreProvider>
      </QueryClientProvider>
    );
  }
  return {
    actions,
    store,
    Wrapper,
    begin: () => actions.beginSceneReview("p", "desktop", pin)!,
  };
}

describe("final project write dispatch", () => {
  it("keeps trajectory mutations fenced during a comparison without blocking unrelated scene writes", async () => {
    const { store, Wrapper } = fixture();
    const trajectory = vi.fn(async () => "saved route");
    const other = vi.fn(async () => "unrelated edit");
    const { result } = renderHook(
      () => ({
        route: useSceneWriteMutation({
          writeScope: "trajectory",
          mutationFn: trajectory,
        }),
        other: useSceneWriteMutation({ mutationFn: other }),
      }),
      { wrapper: Wrapper },
    );
    const before = result.current.route.mutateAsync;
    act(() =>
      store.setState({
        trajectoryWriteEpoch: 1,
        pendingScenePreview: {
          etag: '"1"',
          before: null,
          status: new Map(),
          rendered: false,
          presentation: {
            objects: [],
            trajectory: {
              project_id: "p",
              revision: 1,
              position_segments: [],
              arc_length_table: [],
              total_length: 0,
              duration_seconds: 0,
              motion_profile: { default_speed: 1, keyframes: [] },
              camera_track: {
                default_aim: { kind: "follow_path" },
                default_orientation: {},
                world_up: [0, 1, 0],
                keyframes: [],
                orientation_keyframes: [],
                depth_of_field_keyframes: [],
              },
            },
          },
        },
      }),
    );
    const during = result.current.route.mutateAsync;
    await expect(during()).rejects.toBeInstanceOf(SceneWriteRetiredError);
    await expect(result.current.other.mutateAsync()).resolves.toBe(
      "unrelated edit",
    );
    act(() =>
      store.setState({ trajectoryWriteEpoch: 2, pendingScenePreview: null }),
    );
    await expect(before()).rejects.toBeInstanceOf(SceneWriteRetiredError);
    await expect(during()).rejects.toBeInstanceOf(SceneWriteRetiredError);
    expect(trajectory).not.toHaveBeenCalled();
    await expect(result.current.route.mutateAsync()).resolves.toBe(
      "saved route",
    );
  });

  it("rejects work queued before same-turn exit, and retained calls from before or during review", async () => {
    const { actions, begin, Wrapper } = fixture();
    const transport = vi.fn(async (value: string) => value);
    const held = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const { result } = renderHook(
      () =>
        useSceneWriteMutation({
          mutationFn: transport,
          onMutate: (value) => {
            if (value !== "queued") return;
            entered.resolve();
            return held.promise;
          },
        }),
      { wrapper: Wrapper },
    );
    const before = result.current.mutateAsync;
    const queued = before("queued").catch((error: unknown) => error);
    await entered.promise;
    act(() => {
      actions.endSceneReview(begin());
    });
    held.resolve();
    expect(await queued).toBeInstanceOf(SceneWriteRetiredError);
    await expect(before("old")).rejects.toBeInstanceOf(SceneWriteRetiredError);
    let review: ReturnType<typeof begin>;
    act(() => {
      review = begin();
    });
    const during = result.current.mutateAsync;
    act(() => actions.endSceneReview(review));
    await expect(during("also old")).rejects.toBeInstanceOf(
      SceneWriteRetiredError,
    );
    expect(transport).not.toHaveBeenCalled();
    await expect(result.current.mutateAsync("fresh")).resolves.toBe("fresh");
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("allows readback for an already dispatched write without dispatching it twice", async () => {
    const { actions, begin, Wrapper } = fixture();
    const response = Promise.withResolvers<string>();
    const dispatched = Promise.withResolvers<void>();
    const transport = vi.fn(() => {
      dispatched.resolve();
      return response.promise;
    });
    const reconcile = vi.fn();
    const { result } = renderHook(
      () =>
        useSceneWriteMutation({ mutationFn: transport, onSuccess: reconcile }),
      { wrapper: Wrapper },
    );
    const write = result.current.mutateAsync();
    await dispatched.promise;
    act(() => {
      actions.endSceneReview(begin());
    });
    response.resolve("receipt");
    await expect(write).resolves.toBe("receipt");
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
  });
});
