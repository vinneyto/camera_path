// @vitest-environment happy-dom
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import {
  createEditorStore,
  EditorStoreProvider,
  ResourceScopeProvider,
} from "@camera-path/store";
import type { SceneReviewNotice } from "@camera-path/store/editor-store";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SceneReviewControls } from "./scene-review-controls";

vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ canEdit: true }),
}));

const success = { kind: "applied", text: "Scene proposal applied." } as const;

function mount() {
  const store = createEditorStore();
  const { unmount } = render(
    <ResourceScopeProvider projectId="project">
      <EditorStoreProvider store={store}>
        <EditorActionsProvider actions={createEditorActions(store)}>
          <SceneReviewControls review={null} />
        </EditorActionsProvider>
      </EditorStoreProvider>
    </ResourceScopeProvider>,
  );
  return {
    current: () => store.getState().sceneReviewNotice,
    publish: (notice: SceneReviewNotice) =>
      store.setState({ sceneReviewNotice: notice }),
    unmount,
  };
}

function advance(ms: number) {
  act(() => vi.advanceTimersByTime(ms));
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("waits 5000 ms from the appearance of the success banner, not from Apply", () => {
  const { current, publish } = mount();
  act(() => publish({ kind: "pending", text: "Applying scene proposal…" }));
  advance(6000);
  expect(screen.getByText("Applying scene proposal…")).toBeTruthy();
  act(() => publish(success));
  advance(4999);
  expect(screen.getByText(success.text)).toBeTruthy();
  advance(1);
  expect(screen.queryByText(success.text)).toBeNull();
  expect(current()).toBeNull();
});

it("gives a replacement with identical text its own full interval", () => {
  const { current, publish } = mount();
  const replacement = { ...success };
  act(() => publish(success));
  advance(3000);
  act(() => publish(replacement));
  expect(vi.getTimerCount()).toBe(1);
  advance(4999);
  expect(current()).toBe(replacement);
  expect(screen.getByText(success.text)).toBeTruthy();
  advance(1);
  expect(screen.queryByText(success.text)).toBeNull();
});

it("does not clear a replacement published before the previous effect can clean up", () => {
  const { current, publish } = mount();
  const replacement = { ...success };
  act(() => publish(success));
  advance(4999);
  act(() => {
    publish(replacement);
    vi.advanceTimersByTime(1);
  });
  expect(current()).toBe(replacement);
  advance(5000);
  expect(current()).toBeNull();
});

it("Dismiss clears the success banner and its timer immediately", () => {
  const { current, publish } = mount();
  act(() => publish(success));
  expect(vi.getTimerCount()).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByText(success.text)).toBeNull();
  expect(current()).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it("clears the timer on unmount without changing the stored notice", () => {
  const { current, publish, unmount } = mount();
  act(() => publish(success));
  expect(vi.getTimerCount()).toBe(1);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
  advance(5000);
  expect(current()).toBe(success);
});

it.each<SceneReviewNotice>([
  { kind: "uncertain", text: "Apply could not be verified." },
  { kind: "review", text: "Scene review failed." },
  {
    kind: "rejected",
    pinId: "pin-a",
    text: "Scene changed during review.",
    conflict: true,
    pair: { etag: '"1"', revision: 1 },
  },
])("does not time out a $kind notice that replaces a success", (notice) => {
  const { current, publish } = mount();
  act(() => publish(success));
  act(() => publish(notice));
  expect(vi.getTimerCount()).toBe(0);
  advance(10000);
  expect(current()).toBe(notice);
  if (!notice.pinId || notice.kind === "uncertain") {
    expect(screen.getByText(notice.text)).toBeTruthy();
  }
});
