// @vitest-environment happy-dom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

import { useEditorActions, type EditorActions } from "@camera-path/actions";
import {
  readDesktopCommentSelection,
  useEditorStoreApi,
  type EditorStoreApi,
} from "@camera-path/store";
import type {
  DesktopCommentSelection,
  MobilePointSelection,
} from "@camera-path/types/editor-state";
import { ProjectProviders } from "@host/providers/project-providers";
import { ProjectCommentRoute } from "./project-comment-route";

const route = vi.hoisted(() => ({
  projectId: "fixture-project",
  pinId: undefined as string | undefined,
  mobile: false,
  pins: undefined as string[] | undefined,
  error: false,
  fetching: false,
  push: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useParams: () => ({ projectId: route.projectId, commentId: route.pinId }),
  usePathname: pathname,
  useRouter: () => ({ push: route.push }),
}));
vi.mock("@camera-path/api/resources/use-comment-pins", () => ({
  useCommentPins: () => ({
    data: route.pins && {
      status: 200,
      data: route.pins.map((id) => ({ id })),
    },
    isError: route.error,
    isFetching: route.fetching,
  }),
}));
vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => route.mobile,
}));

afterEach(() => {
  cleanup();
  route.projectId = "fixture-project";
  route.pinId = undefined;
  route.mobile = false;
  route.pins = undefined;
  route.error = false;
  route.fetching = false;
  route.push.mockReset();
});

const base = "/projects/fixture-project";
const saved = (id: string) => ({ kind: "comment", id }) as const;

function pathname() {
  return `/projects/${route.projectId}${route.pinId ? `/comment/${encodeURIComponent(route.pinId)}` : ""}`;
}

function mount(projectId = route.projectId) {
  let actions!: EditorActions;
  let store!: EditorStoreApi;
  function Probe() {
    actions = useEditorActions();
    store = useEditorStoreApi();
    return null;
  }
  function Project() {
    return (
      <ProjectProviders projectId={projectId}>
        <Probe />
        <ProjectCommentRoute projectId={projectId} />
      </ProjectProviders>
    );
  }
  window.history.replaceState(null, "", pathname());
  const { rerender } = render(<Project />);
  return {
    actions,
    store,
    desktop: () => readDesktopCommentSelection(store.getState()),
    mobile: () => store.getState().mobilePointSelection,
    rerender: () => rerender(<Project />),
    receive(pinId: string | undefined) {
      route.pinId = pinId;
      window.history.replaceState(null, "", pathname());
      rerender(<Project />);
    },
  };
}

test("pushes picked saved pins and Close once, and applies exact history entries without writing history", () => {
  route.pins = ["a", "b"];
  const { actions, desktop, receive } = mount();
  act(() => actions.selectDesktopComment(saved("a")));
  act(() => actions.selectDesktopComment(saved("a")));
  const first = desktop();
  receive("a");
  expect(desktop()).toBe(first);
  act(() => actions.selectDesktopComment(saved("b")));
  receive("b");
  act(() => actions.closeDesktopComment(desktop()!));
  receive(undefined);
  expect(route.push.mock.calls).toEqual([
    [`${base}/comment/a`, { scroll: false }],
    [`${base}/comment/b`, { scroll: false }],
    [base, { scroll: false }],
  ]);
  for (const id of ["b", "a", undefined, "a", "b", undefined]) {
    receive(id);
    expect(desktop()).toEqual(id ? saved(id) : null);
  }
  expect(route.push).toHaveBeenCalledTimes(3);
});

test("waits for the latest exact scoped pin, clears a missing/deleted selection, and does not fall back", () => {
  route.pinId = "a";
  const { desktop, receive } = mount();
  expect(desktop()).toBeNull();
  receive("b");
  route.pins = ["a"];
  receive("b");
  expect(desktop()).toBeNull();
  route.pins = ["a", "b"];
  receive("b");
  expect(desktop()).toEqual(saved("b"));
  route.pins = ["a"];
  receive("b");
  expect(desktop()).toBeNull();
  route.error = true;
  receive("a");
  expect(desktop()).toBeNull();
  expect(route.push).not.toHaveBeenCalled();
});

test("ignores another project's route even when a pin ID matches a scoped pin", () => {
  route.pinId = "a";
  route.pins = ["a"];
  const { desktop } = mount("other-project");
  expect(desktop()).toBeNull();
  expect(route.push).not.toHaveBeenCalled();
});

test("restores a direct touch link and keeps the selected pin when the layout changes", () => {
  route.pinId = "a";
  route.pins = ["a"];
  route.mobile = true;
  const { actions, desktop, mobile, receive } = mount();
  expect(mobile()).toEqual(saved("a"));
  expect(desktop()).toBeNull();
  const retired = mobile()!;
  route.mobile = false;
  receive("a");
  expect(mobile()).toBeNull();
  expect(desktop()).toEqual(saved("a"));
  act(() => actions.closeMobilePoint(retired));
  expect(route.push).not.toHaveBeenCalled();
  act(() => actions.closeDesktopComment(desktop()!));
  expect(route.push).toHaveBeenCalledExactlyOnceWith(base, { scroll: false });
});

test("only a saved draft handoff navigates, preserving the action's exact selection and ordinary guards", () => {
  const { actions, desktop, store, mobile, receive } = mount();
  const hit = { position: [1, 2, 3] as [number, number, number], normal: null };
  const draft: DesktopCommentSelection = {
    kind: "surface",
    hit: { ...hit, sceneObjectId: null },
  };
  act(() => actions.selectDesktopComment(draft, { fromCoordinates: true }));
  expect(store.getState().desktopCommentDraft).toBe(draft);
  expect(route.push).not.toHaveBeenCalled();
  act(() => actions.closeDesktopComment(draft));
  expect(route.push).not.toHaveBeenCalled();
  act(() => actions.selectDesktopComment(draft, { fromCoordinates: true }));
  let receipt: ReturnType<EditorActions["completeDesktopComment"]>;
  act(() => {
    receipt = actions.completeDesktopComment(draft, "a");
  });
  expect(desktop()).toBe(receipt);
  expect(route.push).toHaveBeenCalledExactlyOnceWith(`${base}/comment/a`, {
    scroll: false,
  });
  route.pins = ["b"];
  route.fetching = true;
  receive("a");
  expect(desktop()).toBe(receipt);
  route.pins = ["a", "b"];
  route.fetching = false;
  receive("a");
  expect(desktop()).toBe(receipt);
  act(() => actions.closeDesktopComment(desktop()!));
  route.mobile = true;
  receive(undefined);
  route.push.mockClear();
  const touchDraft: MobilePointSelection = {
    kind: "surface",
    hit,
    modelId: null,
  };
  act(() => actions.selectMobilePoint(touchDraft));
  act(() => actions.closeMobilePoint(touchDraft));
  expect(mobile()).toBeNull();
  expect(route.push).not.toHaveBeenCalled();
  act(() => actions.setCameraMode("trajectory"));
  act(() => actions.selectMobilePoint(touchDraft));
  expect(mobile()).toBe(touchDraft);
  expect(store.getState().camera.cameraMode).toBe("trajectory");
  expect(route.push).not.toHaveBeenCalled();
  act(() => actions.closeMobilePoint(touchDraft));
  const savedAtPlayhead = saved("b");
  act(() => actions.selectMobilePoint(savedAtPlayhead));
  expect(mobile()).toBe(savedAtPlayhead);
  expect(route.push).toHaveBeenCalledExactlyOnceWith(`${base}/comment/b`, {
    scroll: false,
  });
});

test("Back restores a saved pin after leaving orbit closed it, without changing history", () => {
  route.pinId = "a";
  route.pins = ["a"];
  const { actions, desktop, receive, store } = mount();
  act(() => actions.setCameraMode("trajectory"));
  expect(route.push).toHaveBeenCalledExactlyOnceWith(base, { scroll: false });
  receive(undefined);
  receive("a");
  expect(desktop()).toEqual(saved("a"));
  expect(store.getState().camera.cameraMode).toBe("orbit");
  expect(route.push).toHaveBeenCalledTimes(1);
});

test.each([false, true])(
  "keeps the active trajectory review owner on its URL while pins refresh (touch=%s)",
  (touch) => {
    route.pinId = "a";
    route.pins = ["a", "b"];
    route.mobile = touch;
    const { actions, desktop, mobile, receive, store } = mount();
    const selection = touch ? mobile : desktop;
    const selected = selection();
    expect(selected).toEqual(saved("a"));
    const trajectory = { position_segments: [{}] } as NonNullable<
      NonNullable<
        ReturnType<typeof store.getState>["pendingScenePreview"]
      >["presentation"]["trajectory"]
    >;
    act(() => {
      store.setState({
        pendingScenePreview: {
          etag: '"7"',
          status: new Map(),
          presentation: { objects: [], trajectory },
          trajectoryOwner: { key: "proposal-a", pinIds: ["a"] },
          before: null,
          rendered: false,
        },
      });
      actions.setCameraMode("trajectory");
      actions.setPlaying(true);
    });
    route.fetching = true;
    receive("a");
    route.fetching = false;
    receive("a");
    expect(selection()).toBe(selected);
    expect(store.getState().camera.cameraMode).toBe("trajectory");
    expect(store.getState().playback.playing).toBe(true);

    receive("b");
    expect(selection()).toEqual(saved("b"));
    expect(store.getState().camera.cameraMode).toBe("orbit");
    expect(store.getState().playback.playing).toBe(false);
    expect(route.push).not.toHaveBeenCalled();
  },
);

test("a delayed Close during browser traversal cannot overwrite the incoming history entry", () => {
  route.pinId = "b";
  route.pins = ["a", "b"];
  const { actions, desktop, receive, rerender } = mount();
  const retired = desktop()!;
  // The browser has popped to A. React has not yet committed the router state.
  act(() => {
    window.history.replaceState(null, "", `${base}/comment/a`);
    window.dispatchEvent(new PopStateEvent("popstate"));
    actions.closeDesktopComment(retired);
  });
  // A pin refresh can render before Next commits A; it must not replay B.
  route.fetching = true;
  rerender();
  expect(desktop()).toBeNull();
  expect(route.push).not.toHaveBeenCalled();
  receive("a");
  expect(desktop()).toEqual(saved("a"));
  expect(route.push).not.toHaveBeenCalled();
});

test("same-path traversal retires a pending pin push without replaying the old route during normal navigation", () => {
  route.pins = ["a", "b"];
  const { actions, desktop, receive, rerender } = mount();
  act(() => actions.selectDesktopComment(saved("a")));
  receive("a");
  act(() => actions.closeDesktopComment(desktop()!));
  receive(undefined);
  act(() => actions.selectDesktopComment(saved("a")));
  receive("a");
  act(() => actions.selectDesktopComment(saved("b")));
  const outgoing = desktop()!;
  expect(window.location.pathname).toBe(`${base}/comment/a`);
  route.fetching = true;
  rerender();
  expect(desktop()).toBe(outgoing);
  expect(outgoing).toEqual(saved("b"));

  // Back two entries lands at the first A. There need not be a React commit.
  act(() => window.dispatchEvent(new PopStateEvent("popstate")));
  expect(desktop()).toEqual(saved("a"));
  act(() => actions.closeDesktopComment(outgoing));
  route.fetching = false;
  rerender();
  expect(desktop()).toEqual(saved("a"));
  expect(route.push.mock.calls).toEqual(
    [`${base}/comment/a`, base, `${base}/comment/a`, `${base}/comment/b`].map(
      (href) => [href, { scroll: false }],
    ),
  );

  // A genuine new pick after the pop can still commit normally.
  act(() => actions.selectDesktopComment(saved("b")));
  receive("b");
  expect(desktop()).toEqual(saved("b"));
  expect(route.push).toHaveBeenCalledTimes(5);
});
