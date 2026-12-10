// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { MobilePointSelection } from "@camera-path/types/editor-state";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MobilePointSheet } from "./mobile-point-sheet";

const state = vi.hoisted(() => ({
  canEdit: true,
  comment: vi.fn(),
  object: vi.fn(),
  reset: vi.fn(),
}));

vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ canEdit: state.canEdit }),
}));
vi.mock("@camera-path/api/resources", () => ({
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

it("opens a focused draft and saves at the selected hit", async () => {
  const close = open();
  expect(screen.getByRole("dialog", { name: "Chair" })).toBeTruthy();
  const field = screen.getByRole("textbox", { name: "Comment text" });
  expect(document.activeElement).toBe(field);
  expect(screen.queryByRole("button", { name: "Add comment" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Add anchor" })).toBeNull();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled,
  ).toBe(true);
  expect(state.comment).not.toHaveBeenCalled();

  fireEvent.change(field, { target: { value: "  Check here  " } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(state.comment).toHaveBeenCalledExactlyOnceWith({
    kind: "create",
    position: [1, 2, 3],
    text: "Check here",
  });
});

it("discards an unsaved draft on close", () => {
  const close = open();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(close).toHaveBeenCalledOnce();
  expect(state.comment).not.toHaveBeenCalled();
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

it("edits a saved pin through the existing pin composer", async () => {
  const close = open(pin);
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  const field = screen.getByRole<HTMLTextAreaElement>("textbox");
  expect(field.value).toBe("<b>Note</b>");
  fireEvent.change(field, { target: { value: "Updated note" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
  expect(close).not.toHaveBeenCalled();
  expect(state.comment).toHaveBeenCalledExactlyOnceWith({
    kind: "update",
    id: "pin",
    text: "Updated note",
  });
});

it("removes the selected object only after confirmation", async () => {
  const close = open();
  const more = screen.getByRole("button", { name: "More" });

  fireEvent.keyDown(more, { key: "Enter" });
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Delete object" }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(state.object).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();

  fireEvent.keyDown(more, { key: "Enter" });
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Delete object" }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Delete object" }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(state.object).toHaveBeenCalledExactlyOnceWith({
    type: "remove",
    cloudId: "model",
  });
  expect(state.comment).not.toHaveBeenCalled();
});
