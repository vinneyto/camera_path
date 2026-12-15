// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { MobilePointSelection } from "@camera-path/types/editor-state";
import { CONTEXT_MENU_Z_INDEX } from "@camera-path/ui-kit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MobilePointSheet } from "./mobile-point-sheet";

const state = vi.hoisted(() => ({
  canEdit: true,
  text: "<b>Note</b>",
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
      data: [{ id: "pin", position: [1, 2, 3], text: state.text }],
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
  render(<MobilePointSheet selection={selection} onClose={close} />);
  return close;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.canEdit = true;
  state.text = "<b>Note</b>";
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("overlays the workspace with only a header and the shared message composer", () => {
  const { container } = render(
    <MobilePointSheet selection={surface} onClose={vi.fn()} />,
  );
  const dialog = screen.getByRole("dialog", { name: "Chair" });
  const header = screen
    .getByRole("heading", { name: "Chair" })
    .closest("header");
  const field = screen.getByRole("textbox", { name: "Comment text" });
  const send = screen.getByRole("button", { name: "Send comment" });

  expect(container.contains(dialog)).toBe(false);
  expect(dialog.parentElement).toBe(document.body);
  expect(Number(dialog.style.zIndex)).toBeGreaterThan(CONTEXT_MENU_Z_INDEX + 2);
  expect(dialog.children).toHaveLength(2);
  expect(dialog.firstElementChild).toBe(header);
  expect(header?.contains(screen.getByRole("button", { name: "Close" }))).toBe(
    true,
  );
  expect(field.closest("form")).toBe(send.closest("form"));
  expect(field.getAttribute("rows")).toBe("1");
  expect(screen.queryByRole("log")).toBeNull();
  expect(screen.queryByRole("button", { name: /attach/i })).toBeNull();
});

it("docks to the visual viewport as the keyboard resizes and pans it without setting a fixed height", () => {
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(
    800,
  );
  const viewport = Object.assign(new EventTarget(), {
    offsetTop: 0,
    offsetLeft: 0,
    height: 800,
    width: 390,
  });
  vi.stubGlobal("visualViewport", viewport);

  open();
  const dialog = screen.getByRole("dialog");
  expect(dialog.style.bottom).toBe("0px");
  expect(dialog.style.width).toBe("390px");
  expect(dialog.style.height).toBe("");

  act(() => {
    viewport.height = 400;
    viewport.dispatchEvent(new Event("resize"));
  });
  expect(dialog.style.bottom).toBe("400px");
  expect(dialog.style.maxHeight).toBe("400px");
  expect(dialog.style.height).toBe("");

  act(() => {
    viewport.offsetTop = 75;
    viewport.offsetLeft = 10;
    viewport.width = 370;
    viewport.dispatchEvent(new Event("scroll"));
  });
  expect(dialog.style.bottom).toBe("325px");
  expect(dialog.style.left).toBe("10px");
  expect(dialog.style.width).toBe("370px");
});

it("opens a draft and saves at the selected hit", async () => {
  const close = open();
  expect(screen.getByRole("dialog", { name: "Chair" })).toBeTruthy();
  const field = screen.getByRole("textbox", { name: "Comment text" });
  expect(screen.queryByRole("button", { name: "Add comment" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Add anchor" })).toBeNull();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Send comment" })
      .disabled,
  ).toBe(true);
  expect(state.comment).not.toHaveBeenCalled();

  fireEvent.change(field, { target: { value: "  Check here  " } });
  fireEvent.click(screen.getByRole("button", { name: "Send comment" }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(state.comment).toHaveBeenCalledExactlyOnceWith({
    kind: "create",
    position: [1, 2, 3],
    text: "Check here",
    sceneObjectId: "model",
  });
});

it("reports visible bounds for an existing pin and refreshes them on resize", () => {
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(
    800,
  );
  const viewport = Object.assign(new EventTarget(), {
    offsetTop: 40,
    offsetLeft: 0,
    height: 500,
    width: 390,
  });
  vi.stubGlobal("visualViewport", viewport);
  let sheetHeight = 190;
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(
    () => sheetHeight,
  );
  const onFrameChange = vi.fn();
  const { unmount } = render(
    <MobilePointSheet
      selection={pin}
      onClose={vi.fn()}
      onFrameChange={onFrameChange}
    />,
  );
  expect(onFrameChange).toHaveBeenLastCalledWith({
    position: [1, 2, 3],
    top: 40,
    bottom: 350,
    markerHalfHeight: 14,
  });
  act(() => {
    viewport.offsetTop = 70;
    viewport.height = 300;
    sheetHeight = 160;
    viewport.dispatchEvent(new Event("resize"));
  });
  expect(onFrameChange).toHaveBeenLastCalledWith({
    position: [1, 2, 3],
    top: 70,
    bottom: 210,
    markerHalfHeight: 14,
  });
  unmount();
  expect(onFrameChange).toHaveBeenLastCalledWith(null);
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
  expect(screen.getByText("<b>Note</b>").tagName).toBe("P");
  expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  expect(screen.queryByRole("button", { name: /note/i })).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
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
  state.text = `<b>Note</b>\n${"long".repeat(40)}`;
  const close = open(pin);
  expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  const frame = screen.getByRole("button", { name: /note/i });
  expect(frame.textContent).toContain(state.text);
  const focusedDuringClick = vi.fn(() => document.activeElement);
  document.addEventListener("click", focusedDuringClick, { once: true });
  fireEvent.click(frame);
  const field = screen.getByRole<HTMLTextAreaElement>("textbox");
  expect(focusedDuringClick.mock.results[0]?.value).toBe(field);
  expect(field.value).toBe(state.text);
  fireEvent.change(field, { target: { value: "Updated note" } });
  fireEvent.click(screen.getByRole("button", { name: "Send comment" }));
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
  const sheetLayer = Number(screen.getByRole("dialog").style.zIndex);

  fireEvent.keyDown(more, { key: "Enter" });
  const menu = await screen.findByRole("menu");
  expect(Number(menu.style.zIndex)).toBeGreaterThan(sheetLayer);
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Delete object" }),
  );
  const confirmation = await screen.findByRole("alertdialog");
  expect(Number(confirmation.style.zIndex)).toBeGreaterThan(sheetLayer);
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
