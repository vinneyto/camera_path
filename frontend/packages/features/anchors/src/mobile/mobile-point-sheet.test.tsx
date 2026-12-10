// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { MobilePointSelection } from "@camera-path/scene-runtime/viewport/mobile-point-provider";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MobilePointSheet } from "./mobile-point-sheet";

const state = vi.hoisted(() => ({
  canEdit: true,
  anchor: vi.fn(),
  comment: vi.fn(),
  object: vi.fn(),
  reset: vi.fn(),
}));

vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ canEdit: state.canEdit }),
}));
vi.mock("@camera-path/api/resources", () => ({
  useAnchors: () => ({ data: { data: [] } }),
  useSceneModels: () => ({ data: { data: [{ id: "model", name: "Chair" }] } }),
}));
vi.mock("@camera-path/api/resources/use-comment-pins", () => ({
  useCommentPins: () => ({
    data: {
      status: 200,
      data: [{ id: "pin", position: [1, 2, 3], text: "<b>Note</b>" }],
    },
  }),
}));
vi.mock("@camera-path/actions", () => ({
  useAddAnchorMutation: () => ({ mutateAsync: state.anchor }),
  useSceneObjectActionMutation: () => ({
    mutateAsync: state.object,
    reset: state.reset,
  }),
}));
vi.mock(
  "@camera-path/actions/mutations/comment-pins/use-comment-pin-mutation",
  () => ({
    useCommentPinMutation: () => ({
      mutateAsync: state.comment,
      reset: state.reset,
    }),
  }),
);

const surface: MobilePointSelection = {
  kind: "surface",
  modelId: "model",
  hit: { position: [1, 2, 3], normal: [0, 1, 0] },
};
const pin: MobilePointSelection = {
  kind: "comment",
  id: "pin",
  position: [1, 2, 3],
};

function open(selection = surface) {
  const close = vi.fn();
  render(
    <MobilePointSheet
      selection={selection}
      onClose={close}
      onPosition={vi.fn()}
    />,
  );
  return close;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.canEdit = true;
});
afterEach(cleanup);

it("opens a draft without focusing the editor and saves at the selected hit", async () => {
  const close = open();
  expect(screen.getByRole("dialog", { name: "Chair" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Add comment" }));
  const field = screen.getByRole("textbox", { name: "Comment text" });
  expect(document.activeElement).not.toBe(field);
  expect(state.comment).not.toHaveBeenCalled();

  fireEvent.change(field, { target: { value: "  Check here  " } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(state.comment).toHaveBeenCalledExactlyOnceWith({
    kind: "create",
    position: [1, 2, 3],
    text: "Check here",
  });
  expect(state.anchor).not.toHaveBeenCalled();
});

it("discards an unsaved draft on close and uses the same hit for Add anchor", async () => {
  const close = open();
  fireEvent.click(screen.getByRole("button", { name: "Add comment" }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(close).toHaveBeenCalledOnce();
  expect(state.comment).not.toHaveBeenCalled();

  cleanup();
  const closeAfterAnchor = open();
  fireEvent.click(screen.getByRole("button", { name: "Add anchor" }));
  await waitFor(() => expect(closeAfterAnchor).toHaveBeenCalledOnce());
  expect(state.anchor).toHaveBeenCalledWith(
    expect.objectContaining({
      surface_position: [1, 2, 3],
      surface_normal: [0, 1, 0],
      lift_axis: "world_up",
    }),
  );
});

it("shows the saved text to a viewer without mutation actions", () => {
  state.canEdit = false;
  open(pin);
  expect(screen.getByText("<b>Note</b>")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  expect(screen.queryByRole("button", { name: "More" })).toBeNull();
});

it("uses More to delete the pin without removing a scene object", async () => {
  const close = open(pin);
  fireEvent.keyDown(screen.getByRole("button", { name: "More" }), {
    key: "Enter",
  });
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Delete comment pin" }),
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Delete comment pin" }),
  );
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(state.comment).toHaveBeenCalledExactlyOnceWith({
    kind: "delete",
    id: "pin",
  });
  expect(state.object).not.toHaveBeenCalled();
});
