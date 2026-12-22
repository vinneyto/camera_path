// @vitest-environment happy-dom
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { AuthProvider, useAuth } from "@camera-path/api/identity/auth-provider";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { slots } from "@camera-path/feature-anchors";
import {
  useViewportServices,
  ViewportProvider,
} from "@camera-path/scene-runtime/viewport/viewport-provider";
import {
  createEditorStore,
  EditorStoreProvider,
  ResourceScopeProvider,
} from "@camera-path/store";
import type {
  CommentSceneView,
  CommentThreadCreate,
} from "@camera-path/types/api";
import type { MobilePointSelection } from "@camera-path/types/editor-state";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useLayoutEffect } from "react";
import { afterEach, expect, test, vi } from "vitest";
import type { EditorCommentDraftHandle } from "../editor-window-api";
import { EditorWindow } from "./editor-window";

const fixture = vi.hoisted(() => ({ mobile: false, post: vi.fn() }));
vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => fixture.mobile,
}));
vi.mock("@camera-path/api/resources", () => ({ useSceneModels: () => ({}) }));
vi.mock("@camera-path/api/resources/use-comment-pins", () => ({
  useCommentPins: () => ({}),
}));
vi.mock("@camera-path/api/resources/use-comment-thread", async (original) => ({
  ...(await original<object>()),
  useCommentThread: () => ({}),
}));
vi.mock(
  "@camera-path/actions/mutations/comment-pins/use-submit-comment-thread-message",
  () => ({
    useSubmitCommentThreadMessage: () => ({
      async submit(
        { body }: { body: CommentThreadCreate },
        authorize?: () => void,
      ) {
        authorize?.();
        await fixture.post(body.text);
        return { pin: { id: "saved" } };
      },
    }),
  }),
);

const view: CommentSceneView = {
  version: 1,
  css_width: 640,
  css_height: 480,
  raster_width: 640,
  raster_height: 480,
  view_matrix: [],
  projection_matrix: [],
  ndc_depth: "minus_one_to_one",
};

function Frame() {
  const { frameCapture } = useViewportServices();
  useLayoutEffect(() => {
    const disconnect = frameCapture.connect(() => {});
    frameCapture.recordView(view);
    return disconnect;
  }, [frameCapture]);
  return null;
}

function Identity() {
  const { userId } = useAuth();
  return <output aria-label="Current identity">{userId}</output>;
}

function mount(mobile: boolean) {
  fixture.mobile = mobile;
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  const setEditor = (id: string, username = id) =>
    client.setQueryData(editorSessionQueryKey, { user_id: id, username });
  setEditor("A");
  render(
    <QueryClientProvider client={client}>
      <AuthProvider>
        <ResourceScopeProvider projectId="project">
          <EditorStoreProvider store={store}>
            <EditorActionsProvider actions={actions}>
              <ViewportProvider>
                <EditorWindow requestedRenderer="webgl" />
                <Frame />
                <Identity />
                {slots.project.sceneOverlay.map((Overlay, index) => (
                  <Overlay key={index} />
                ))}
              </ViewportProvider>
            </EditorActionsProvider>
          </EditorStoreProvider>
        </ResourceScopeProvider>
      </AuthProvider>
    </QueryClientProvider>,
  );
  return {
    setEditor,
    actions,
    selected: () =>
      mobile
        ? store.getState().mobilePointSelection
        : store.getState().desktopCommentDraft,
    open(text: string) {
      let draft!: EditorCommentDraftHandle;
      act(() => {
        draft = window.editor!.openCommentDraft({ position: [1, 2, 3], text });
      });
      return draft;
    },
  };
}

afterEach(() => {
  cleanup();
  fixture.post.mockReset();
});

test("pending viewport reads cannot survive even a same-turn editor switch back", async () => {
  const { setEditor } = mount(false);
  vi.useFakeTimers();
  try {
    const wait = expect(window.editor!.waitForFrame()).rejects.toThrow(
      /no longer active/,
    );
    const pixels = expect(window.editor!.capture()).rejects.toThrow(
      /no longer active/,
    );
    await act(async () => {
      setEditor("B");
      setEditor("A");
      await Promise.all([wait, pixels]);
    });
    expect(window.editor!.getStatus().state).toBe("ready");
  } finally {
    vi.useRealTimers();
  }
});

test.each([false, true])(
  "another editor never inherits browser draft text (mobile=%s)",
  async (mobile) => {
    const { open, setEditor, selected } = mount(mobile);
    open("A's private seed");
    const input = screen.getByRole<HTMLTextAreaElement>("textbox");
    expect(input.value).toBe("A's private seed");
    fireEvent.change(input, { target: { value: "A's private edited text" } });
    expect(input.value).toBe("A's private edited text");

    act(() => {
      setEditor("B");
    });
    await waitFor(() =>
      expect(screen.getByLabelText("Current identity").textContent).toBe("B"),
    );
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(selected()).toBeNull();
    expect(fixture.post).not.toHaveBeenCalled();
  },
);

test.each([false, true])(
  "a retained ordinary Send cannot dispatch as B before render (mobile=%s)",
  async (mobile) => {
    const { open, setEditor } = mount(mobile);
    open("A's stale draft");
    const send = screen.getByRole("button", { name: "Send comment" });
    await act(async () => {
      setEditor("B");
      expect(screen.getByLabelText("Current identity").textContent).toBe("A");
      fireEvent.click(send);
    });
    expect(fixture.post).not.toHaveBeenCalled();
  },
);

test.each([false, true])(
  "a retained bridge handle never returns to life after pre-render A→B→A (mobile=%s)",
  async (mobile) => {
    const { open, setEditor } = mount(mobile);
    const old = open("A's stale draft");
    await act(async () => {
      setEditor("B");
      setEditor("A");
      expect(screen.getByLabelText("Current identity").textContent).toBe("A");
      await expect(old.submit()).rejects.toThrow(/no longer active/);
    });
    expect(fixture.post).not.toHaveBeenCalled();

    const fresh = open("A's fresh draft");
    await act(async () => {
      await fresh.submit();
    });
    expect(fixture.post.mock.calls).toEqual([["A's fresh draft"]]);
  },
);

test("switching identity during browser draft validation cannot open an old editor's draft", () => {
  const { setEditor, selected } = mount(false);
  act(() => {
    expect(() =>
      window.editor!.openCommentDraft({
        position: [1, 2, 3],
        get text() {
          setEditor("B");
          setEditor("A");
          return "A's private seed";
        },
      }),
    ).toThrow(/no longer active/);
    expect(selected()).toBeNull();
  });
});

test("refreshing the same editor identity leaves the exact draft active", async () => {
  const { open, setEditor, selected } = mount(false);
  const draft = open("A's current draft");
  const selection = selected();
  await act(async () => {
    setEditor("A", "new display name");
    expect(selected()).toBe(selection);
    await draft.submit();
  });
  expect(fixture.post.mock.calls).toEqual([["A's current draft"]]);
});

test("an already dispatched browser draft is not replayed or shown after an identity round trip", async () => {
  const { open, setEditor, selected, actions } = mount(true);
  const old = open("A's unconfirmed write");
  const response = Promise.withResolvers<void>();
  fixture.post.mockReturnValueOnce(response.promise);
  let original!: Promise<void>;
  await act(async () => {
    original = old.submit();
    // Observe the rejection now, before the held response is released.
    void original.catch(() => {});
  });
  expect(fixture.post.mock.calls).toEqual([["A's unconfirmed write"]]);
  const native: MobilePointSelection = {
    kind: "surface",
    modelId: null,
    hit: { position: [3, 2, 1], normal: null },
  };
  // An unrelated native selection can already own the sheet when auth changes.
  act(() => {
    const oldSelection = selected();
    if (oldSelection?.kind !== "surface" || !("modelId" in oldSelection))
      throw new Error("Expected the browser's mobile draft");
    actions.closeMobilePoint(oldSelection);
    actions.selectMobilePoint(native);
  });
  expect(selected()).toBe(native);
  await act(async () => {
    setEditor("B");
    expect(selected()).toBe(native);
    setEditor("A");
    expect(selected()).toBe(native);
    response.reject(new Error("Response lost"));
    await expect(original).rejects.toThrow(/blocked/);
  });
  expect(screen.queryByText(/A's unconfirmed write/)).toBeNull();
  expect(fixture.post).toHaveBeenCalledOnce();
  act(() => actions.closeMobilePoint(native));

  const fresh = open("A's fresh write");
  await act(async () => {
    await fresh.submit();
  });
  expect(fixture.post.mock.calls).toEqual([
    ["A's unconfirmed write"],
    ["A's fresh write"],
  ]);
});
