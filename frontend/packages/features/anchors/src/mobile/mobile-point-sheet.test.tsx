// @vitest-environment happy-dom
import { ContextMenuProvider } from "@camera-path/ui-kit/context-menu-provider";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { CommentSceneView } from "@camera-path/types/api";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { MobilePointSelection } from "@camera-path/types/editor-state";
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { createEditorStore, ResourceScopeProvider } from "@camera-path/store";
import {
  ViewportProvider,
  useViewportServices,
} from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useLayoutEffect, useState, type ComponentProps } from "react";
import { CONTEXT_MENU_Z_INDEX } from "@camera-path/ui-kit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MobilePointSheet } from "./mobile-point-sheet";
import { useCommentSubmission } from "../comments/use-comment-submission";

const state = vi.hoisted(() => ({
  canEdit: true,
  text: "<b>Note</b>",
  comment: vi.fn(),
  submit: vi.fn(),
  assertDraft: vi.fn(),
  encode: vi.fn(),
  readThread: vi.fn(),
  object: vi.fn(),
  reset: vi.fn(),
  view: undefined as CommentSceneView | undefined,
  captureMode: undefined as "displayed" | "comparison" | undefined,
  captureEvents: [] as string[],
}));

vi.mock(
  "@camera-path/actions/mutations/comment-pins/use-submit-comment-thread-message",
  () => ({
    useSubmitCommentThreadMessage: () => ({
      submit: state.submit,
      async submitWithReceipt(
        submission: unknown,
        beforeDispatch?: () => void,
      ) {
        beforeDispatch?.();
        return {
          data: await state.submit(submission, beforeDispatch),
          headers: new Headers({ ETag: '"1"' }),
          pinMissing: false,
        };
      },
    }),
  }),
);
vi.mock("@camera-path/scene-runtime/viewport/encode-scene-annotation", () => ({
  encodeSceneAnnotation: state.encode,
}));
vi.mock("@camera-path/api/resources/use-comment-thread", () => ({
  useCommentThread: (pinId: string | undefined, canEdit: boolean) => {
    state.readThread(pinId, canEdit);
    return pinId && canEdit
      ? {
          data: {
            status: 200,
            data: {
              pin: {
                id: "pin",
                position: [1, 2, 3],
                text: state.text,
                status: "done",
              },
              messages: [
                {
                  id: "pin",
                  text: state.text,
                  author_id: null,
                  attachments: [],
                },
                {
                  id: "reply",
                  text: "One prior reply",
                  author_id: null,
                  attachments: [],
                },
              ],
            },
          },
        }
      : {};
  },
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
vi.mock("@camera-path/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@camera-path/actions")>()),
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

function FrameSource() {
  const { events, frameCapture } = useViewportServices();
  useLayoutEffect(() => {
    const copy = () => ({
      pixels: document.createElement("canvas"),
      css_width: 390,
      css_height: 720,
      view_matrix: [],
      projection_matrix: [],
      ndc_depth: "minus_one_to_one" as const,
    });
    const stop = events.subscribe("stopOrbitInertia", () =>
      state.captureEvents.push("stop"),
    );
    const disconnect = frameCapture.connect(
      () => {
        state.captureEvents.push("queued");
        frameCapture.accept(copy);
      },
      undefined,
      state.captureMode === "comparison"
        ? () => ({ isCurrent: () => true, subscribe: () => () => {} })
        : undefined,
      state.captureMode
        ? () => (state.captureMode === "comparison" ? false : () => true)
        : undefined,
    );
    if (state.captureMode === "displayed")
      frameCapture.recordDisplayed(() => {
        state.captureEvents.push("displayed");
        return copy();
      });
    frameCapture.recordView(state.view);
    return () => {
      stop();
      disconnect();
    };
  }, [events, frameCapture]);
  return null;
}

function TestSheetBody(
  props: Omit<ComponentProps<typeof MobilePointSheet>, "submission">,
) {
  const { commentComposer } = useViewportServices();
  const { selection } = props;
  useLayoutEffect(() => {
    if (selection.kind === "surface" && selection.browserDraft)
      commentComposer.bindDraft(selection, state.assertDraft);
  }, [commentComposer, selection]);
  const submission = useCommentSubmission<MobilePointSelection>(
    state.canEdit ? "editor" : null,
    "mobile",
    () => props.onClose(),
    props.onClose,
  );
  return (
    <>
      <FrameSource />
      <MobilePointSheet {...props} submission={submission} />
    </>
  );
}

function TestSheet({
  projectId = "touch-project",
  ...props
}: Omit<ComponentProps<typeof MobilePointSheet>, "submission"> & {
  projectId?: string;
}) {
  const { selection } = props;
  const [{ store, actions }] = useState(() => {
    const store = createEditorStore();
    store.setState({ mobilePointSelection: selection });
    return { store, actions: createEditorActions(store) };
  });
  useLayoutEffect(() => {
    store.setState({ mobilePointSelection: selection });
  }, [store, selection]);
  return (
    <QueryClientProvider client={client}>
      <ResourceScopeProvider projectId={projectId}>
        <EditorActionsProvider actions={actions}>
          <ContextMenuProvider>
            <ViewportProvider>
              <TestSheetBody {...props} />
            </ViewportProvider>
          </ContextMenuProvider>
        </EditorActionsProvider>
      </ResourceScopeProvider>
    </QueryClientProvider>
  );
}

function open(selection = surface) {
  const close = vi.fn();
  render(<TestSheet selection={selection} onClose={close} />);
  return close;
}

const sessionId = "00000000-0000-4000-8000-000000000001";
let client: QueryClient;
beforeEach(() => {
  client = new QueryClient();
  client.setQueryData(editorSessionQueryKey, {
    username: "editor@example.test",
    user_id: "editor",
    session_id: sessionId,
  });
  vi.clearAllMocks();
  state.canEdit = true;
  state.view = undefined;
  state.captureMode = undefined;
  state.captureEvents = [];
  state.text = "<b>Note</b>";
  state.submit.mockReset().mockResolvedValue({ pin: { id: "pin" } });
  state.assertDraft.mockReset();
  state.encode.mockReset().mockReturnValue({ png_base64: "saved-png" });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function chooseAttachment(name: string) {
  const trigger = screen.getByRole("button", { name: "Add attachment" });
  fireEvent.keyDown(trigger, { key: "Enter" });
  fireEvent.click(screen.getByRole("menuitem", { name }));
}

function startScreenshot() {
  fireEvent.click(screen.getByRole("button", { name: "Screenshot" }));
}

it.each(["displayed", "comparison"] as const)(
  "snaps the touch composer in %s mode, stopping inertia only before a queued comparison",
  async (mode) => {
    state.captureMode = mode;
    // Both paths start with unsettled orbit inertia; only the comparison may
    // stop it before requesting a future draw.
    open(pin);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Screenshot" }), {
      pointerType: "touch",
    });
    startScreenshot();
    await screen.findByLabelText("Annotation canvas");
    expect(state.captureEvents).toEqual(
      mode === "comparison" ? ["stop", "queued"] : ["displayed"],
    );
    expect(state.submit).not.toHaveBeenCalled();
  },
);

it("overlays the workspace with only a header and the shared message composer", () => {
  const { container } = render(
    <TestSheet selection={surface} onClose={vi.fn()} />,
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
  const add = screen.getByRole("button", { name: "Add attachment" });
  expect(add.closest("form")).toBe(field.closest("form"));
  expect(add.parentElement?.classList.contains("mr-auto")).toBe(true);
  expect(send.classList.contains("rounded-full")).toBe(true);
});

it("queues supported originals on the mobile placement sheet and only sends remaining files on Send", async () => {
  const close = open();
  const picker = screen.getByLabelText("Choose comment files");
  const attach = screen.getByRole("button", { name: "Add attachment" });
  const nativePicker = vi.spyOn(picker, "click");
  chooseAttachment("Attach file");
  expect(nativePicker).toHaveBeenCalledOnce();
  expect(picker.getAttribute("accept")).toContain("application/pdf");
  const selected = [
    new File(["PNG"], "frame.png", { type: "image/png" }),
    new File(["PDF"], "map.pdf", { type: "application/pdf" }),
  ];
  fireEvent.change(picker, { target: { files: selected } });
  const remove = await screen.findByRole("button", {
    name: "Remove frame.png",
  });
  expect(state.submit).not.toHaveBeenCalled();
  fireEvent.click(remove);
  expect(document.activeElement).toBe(attach);

  const send = screen.getByRole<HTMLButtonElement>("button", {
    name: "Send comment",
  });
  fireEvent.change(screen.getByRole("textbox", { name: "Comment text" }), {
    target: { value: "Maps" },
  });
  fireEvent.change(picker, {
    target: {
      files: [new File(["GIF"], "animated.gif", { type: "image/gif" })],
    },
  });
  await screen.findByText(/No new files were attached/);
  expect(send.disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss file error" }));
  fireEvent.click(send);
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(state.submit).toHaveBeenCalledOnce();
  const [submitted] = state.submit.mock.calls[0];
  expect(submitted.kind).toBe("create");
  expect(submitted.body).toMatchObject({
    text: "Maps",
    file_attachments: [{ filename: "map.pdf", content_base64: "UERG" }],
  });
  expect(JSON.parse(submitted.serializedBody)).toEqual(submitted.body);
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
  expect(state.submit).toHaveBeenCalledExactlyOnceWith(
    {
      kind: "create",
      reviewedSessionId: sessionId,
      canonicalSessionBoundSend: true,
      body: {
        position: [1, 2, 3],
        text: "Check here",
        scene_object_id: "model",
        client_message_id: expect.any(String),
      },
    },
    expect.any(Function),
  );
  expect(state.comment).not.toHaveBeenCalled();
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
    <TestSheet
      selection={pin}
      onClose={vi.fn()}
      onFrameChange={onFrameChange}
    />,
  );
  expect(onFrameChange).toHaveBeenLastCalledWith({
    position: [1, 2, 3],
    top: 40,
    bottom: 350,
    markerHalfHeight: 16,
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
    markerHalfHeight: 16,
  });
  unmount();
  expect(onFrameChange).toHaveBeenLastCalledWith(null);
});

it("keeps a touch browser draft's text when its dispatch guard retires after a lost response", async () => {
  const onClose = vi.fn();
  const oldDraft: MobilePointSelection = {
    ...surface,
    browserDraft: { id: "touch-old", text: "Unconfirmed touch note" },
  };
  state.submit.mockRejectedValueOnce(new TypeError("Lost response"));
  const mounted = render(<TestSheet selection={oldDraft} onClose={onClose} />);
  const send = () =>
    screen.getByRole<HTMLButtonElement>("button", { name: "Send comment" });
  fireEvent.click(send());
  await screen.findByText(/check the thread.*saved/i);
  state.assertDraft.mockImplementationOnce(() => {
    throw new Error("Renderer retired");
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Retry original comment" }),
  );
  expect(
    screen.queryByRole("button", { name: "Retry original comment" }),
  ).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: "Continue with a new comment" }),
  );
  expect(onClose).toHaveBeenCalledWith(oldDraft);
  expect(
    screen.getByText("Unconfirmed touch note", { selector: "p" }),
  ).toBeTruthy();
  fireEvent.submit(send().form!);
  expect(state.submit).toHaveBeenCalledTimes(1);

  const newDraft: MobilePointSelection = { ...surface };
  mounted.rerender(<TestSheet selection={newDraft} onClose={onClose} />);
  fireEvent.change(screen.getByRole("textbox", { name: "Comment text" }), {
    target: { value: "New touch note" },
  });
  fireEvent.click(send());
  await waitFor(() => expect(state.submit).toHaveBeenCalledTimes(2));
  expect(state.submit.mock.calls[1][0].body.text).toBe("New touch note");
  expect(screen.getByText("Unconfirmed touch note")).toBeTruthy();
  mounted.rerender(
    <TestSheet
      projectId="other-project"
      selection={newDraft}
      onClose={onClose}
    />,
  );
  expect(screen.queryByText("Unconfirmed touch note")).toBeNull();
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
  expect(screen.queryByText("One prior reply")).toBeNull();
  expect(state.readThread).toHaveBeenLastCalledWith("pin", false);
});

it("deletes from the header without removing a scene object", async () => {
  const close = open(pin);
  fireEvent.click(screen.getByRole("button", { name: "Delete comment pin" }));
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Delete comment pin" }),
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
  const reply = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "Comment text",
  });
  fireEvent.change(reply, { target: { value: "Unsent reply" } });
  const frame = screen.getByRole("button", { name: /edit comment/i });
  expect(frame.textContent).toContain(state.text);
  const focusedDuringClick = vi.fn(() => document.activeElement);
  document.addEventListener("click", focusedDuringClick, { once: true });
  fireEvent.click(frame);
  const field = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "Edit first comment text",
  });
  expect(focusedDuringClick.mock.results[0]?.value).toBe(field);
  expect(field.value).toBe(state.text);
  expect(screen.queryByRole("button", { name: "Screenshot" })).toBeNull();
  fireEvent.change(field, { target: { value: "Updated note" } });
  fireEvent.click(screen.getByRole("button", { name: "Save edit" }));
  await waitFor(() =>
    expect(
      screen.queryByRole("textbox", { name: "Edit first comment text" }),
    ).toBeNull(),
  );
  expect(reply.value).toBe("Unsent reply");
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

it("keeps the same draft field mounted and restores the thread on X without sending", async () => {
  open(pin);
  const field = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "Comment text",
  });
  const history = screen.getByLabelText("Comment history");
  const historyRegion = history.parentElement!;
  expect(historyRegion.hidden).toBe(false);
  fireEvent.change(field, { target: { value: "A draft" } });
  field.focus();
  startScreenshot();
  await screen.findByLabelText("Annotation canvas");
  expect(historyRegion.hidden).toBe(true);
  expect(screen.getByRole("textbox")).toBe(field);
  await waitFor(() => expect(document.activeElement).toBe(field));
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Send comment" })
      .disabled,
  ).toBe(false);
  fireEvent.change(field, { target: { value: "Typed while drawing" } });
  fireEvent.click(screen.getByRole("button", { name: "Close annotation" }));
  expect(historyRegion.hidden).toBe(false);
  expect(screen.getByLabelText("Comment history")).toBe(history);
  expect(screen.queryByLabelText("Annotation canvas")).toBeNull();
  expect(field.value).toBe("Typed while drawing");
  expect(state.submit).not.toHaveBeenCalled();
  expect(state.comment).not.toHaveBeenCalled();
});

it("sends a clean screenshot after undoing the only touch stroke", async () => {
  open(pin);
  const field = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "Comment text",
  });
  fireEvent.change(field, { target: { value: "Clean mobile screenshot" } });
  field.focus();
  startScreenshot();
  const marks =
    await screen.findByLabelText<HTMLCanvasElement>("Annotation canvas");
  vi.spyOn(marks, "getBoundingClientRect").mockReturnValue(
    new DOMRect(5, 10, 200, 400),
  );
  marks.setPointerCapture = vi.fn();
  const pointer = {
    pointerId: 7,
    pointerType: "touch",
    isPrimary: true,
    button: 0,
  };
  const undo = screen.getByRole<HTMLButtonElement>("button", { name: "Undo" });
  const redo = screen.getByRole<HTMLButtonElement>("button", { name: "Redo" });
  expect(undo.disabled).toBe(true);
  expect(redo.disabled).toBe(true);
  fireEvent.pointerDown(marks, { ...pointer, clientX: 55, clientY: 110 });
  fireEvent.pointerMove(marks, { ...pointer, clientX: 155, clientY: 310 });
  fireEvent.pointerUp(marks, { ...pointer, clientX: 155, clientY: 310 });
  expect(undo.disabled).toBe(false);
  fireEvent.click(undo);
  expect(undo.disabled).toBe(true);
  expect(redo.disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Send comment" }));
  await waitFor(() => expect(state.submit).toHaveBeenCalledOnce());
  expect(state.encode.mock.calls[0]?.[1]).toEqual([]);
  expect(state.submit.mock.calls[0][0].body).toMatchObject({
    text: "Clean mobile screenshot",
    annotation: { png_base64: "saved-png" },
  });
});

it("keeps stationary pen pressure and ignores release pressure in the saved stroke", async () => {
  open(pin);
  fireEvent.change(screen.getByRole("textbox", { name: "Comment text" }), {
    target: { value: "Pressure sample" },
  });
  startScreenshot();
  const marks =
    await screen.findByLabelText<HTMLCanvasElement>("Annotation canvas");
  vi.spyOn(marks, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 100, 100),
  );
  marks.setPointerCapture = vi.fn();
  const pen = { pointerId: 13, pointerType: "pen", isPrimary: true, button: 0 };
  fireEvent.pointerDown(marks, {
    ...pen,
    buttons: 1,
    clientX: 10,
    clientY: 20,
    pressure: 0.16,
  });
  fireEvent.pointerMove(marks, {
    ...pen,
    buttons: 1,
    clientX: 10,
    clientY: 20,
    pressure: 0,
  });
  fireEvent.pointerMove(marks, {
    ...pen,
    buttons: 1,
    clientX: 20,
    clientY: 20,
    pressure: 0.04,
  });
  fireEvent.pointerUp(marks, {
    ...pen,
    buttons: 0,
    clientX: 25,
    clientY: 20,
    pressure: 0,
  });
  // A device reporting only Pointer Events' 0.5 default uses speed fallback.
  fireEvent.pointerDown(marks, {
    ...pen,
    buttons: 1,
    clientX: 50,
    clientY: 20,
    pressure: 0.5,
  });
  fireEvent.pointerUp(marks, {
    ...pen,
    buttons: 0,
    clientX: 55,
    clientY: 20,
    pressure: 0,
  });
  fireEvent.pointerDown(marks, {
    ...pen,
    buttons: 1,
    clientX: 60,
    clientY: 20,
    pressure: 0.5,
  });
  fireEvent.pointerMove(marks, {
    ...pen,
    buttons: 1,
    clientX: 62,
    clientY: 20,
    pressure: 0.5,
  });
  fireEvent.pointerMove(marks, {
    ...pen,
    buttons: 1,
    clientX: 65,
    clientY: 20,
    pressure: 1,
  });
  fireEvent.pointerUp(marks, {
    ...pen,
    buttons: 0,
    clientX: 65,
    clientY: 20,
    pressure: 0,
  });
  fireEvent.pointerDown(marks, {
    ...pen,
    buttons: 1,
    clientX: 95,
    clientY: 20,
    pressure: 0.5,
  });
  fireEvent.pointerMove(marks, {
    ...pen,
    buttons: 1,
    clientX: 100,
    clientY: 20,
    pressure: 0.5,
  });
  // The first actual pressure sample lands on the same clamped point.
  fireEvent.pointerMove(marks, {
    ...pen,
    buttons: 1,
    clientX: 110,
    clientY: 20,
    pressure: 0,
  });
  fireEvent.pointerUp(marks, {
    ...pen,
    buttons: 0,
    clientX: 120,
    clientY: 20,
    pressure: 0,
  });
  fireEvent.click(screen.getByRole("button", { name: "Send comment" }));
  await waitFor(() => expect(state.submit).toHaveBeenCalledOnce());
  expect(state.encode.mock.calls[0]?.[1]).toMatchObject([
    {
      points: [
        [0.1, 0.2],
        [0.2, 0.2],
        [0.25, 0.2],
      ],
      width_factors: [0.25, 0.4, 0.4],
    },
    {
      points: [
        [0.5, 0.2],
        [0.55, 0.2],
      ],
      width_factors: [0.8, 0.8],
    },
    {
      points: [
        [0.6, 0.2],
        [0.62, 0.2],
        [0.65, 0.2],
      ],
      width_factors: [0.78, 0.78, 1],
    },
    {
      points: [
        [0.95, 0.2],
        [1, 0.2],
      ],
      width_factors: [0.78, 0.25],
    },
  ]);
});

it.each(["separate events", "one batch", "batched lift and recontact"])(
  "saves separate pen strokes with the barrel button held through recontact (%s)",
  async (timing) => {
    open(pin);
    fireEvent.change(screen.getByRole("textbox", { name: "Comment text" }), {
      target: { value: "Pen tip release" },
    });
    startScreenshot();
    const marks =
      await screen.findByLabelText<HTMLCanvasElement>("Annotation canvas");
    vi.spyOn(marks, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 100, 100),
    );
    let captured = false;
    marks.setPointerCapture = vi.fn(() => {
      captured = true;
    });
    marks.hasPointerCapture = vi.fn(() => captured);
    marks.releasePointerCapture = vi.fn(() => {
      captured = false;
    });
    const pen = {
      pointerId: 13,
      pointerType: "pen",
      isPrimary: true,
      clientY: 20,
    };
    const move = (
      button: number,
      buttons: number,
      clientX: number,
      pressure: number,
    ) =>
      fireEvent.pointerMove(marks, {
        ...pen,
        button,
        buttons,
        clientX,
        pressure,
      });
    const firstContact = () => {
      fireEvent.pointerDown(marks, {
        ...pen,
        button: 0,
        buttons: 1,
        clientX: 10,
        pressure: 0.16,
      });
      move(2, 3, 20, 0.04);
    };
    const liftAndRecontact = () => {
      move(0, 2, 30, 0);
      move(-1, 2, 40, 0);
      move(0, 3, 110, 1); // The move is delivered to the canvas from outside.
      move(-1, 3, 50, 1);
      move(0, 2, 55, 0);
      move(0, 3, 60, 1);
      // The first contact's delayed capture loss must not end this stroke.
      fireEvent.lostPointerCapture(marks, pen);
      move(-1, 3, 70, 0.16);
      captured = false;
      fireEvent.lostPointerCapture(marks, pen);
      move(-1, 3, 80, 1);
      move(0, 2, 85, 0);
      fireEvent.pointerUp(marks, {
        ...pen,
        button: 2,
        buttons: 0,
        clientX: 90,
        pressure: 0,
      });
    };
    if (timing === "one batch") {
      act(() => {
        firstContact();
        liftAndRecontact();
      });
    } else {
      firstContact();
      if (timing === "batched lift and recontact") act(liftAndRecontact);
      else liftAndRecontact();
    }

    fireEvent.click(screen.getByRole("button", { name: "Send comment" }));
    await waitFor(() => expect(state.submit).toHaveBeenCalledOnce());
    expect(state.encode.mock.calls[0]?.[1]).toMatchObject([
      {
        points: [
          [0.1, 0.2],
          [0.2, 0.2],
        ],
        width_factors: [0.55, 0.4],
      },
      {
        points: [
          [0.6, 0.2],
          [0.7, 0.2],
        ],
        width_factors: [1, 0.55],
      },
    ]);
    expect(marks.releasePointerCapture).toHaveBeenCalledExactlyOnceWith(13);
    expect(marks.setPointerCapture).toHaveBeenCalledTimes(2);
    expect(marks.setPointerCapture).toHaveBeenLastCalledWith(13);
  },
);

it("does not rewrite the last stored width when releasing a capped pen stroke", async () => {
  open(pin);
  fireEvent.change(screen.getByRole("textbox", { name: "Comment text" }), {
    target: { value: "Capped pen stroke" },
  });
  startScreenshot();
  const marks =
    await screen.findByLabelText<HTMLCanvasElement>("Annotation canvas");
  vi.spyOn(marks, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 4096, 100),
  );
  marks.setPointerCapture = vi.fn();
  const pen = {
    pointerId: 13,
    pointerType: "pen",
    isPrimary: true,
    clientY: 20,
  };
  fireEvent.pointerDown(marks, {
    ...pen,
    button: 0,
    buttons: 1,
    clientX: 0,
    pressure: 0.04,
  });
  act(() => {
    for (let x = 1; x < 2048; x++) {
      fireEvent.pointerMove(marks, {
        ...pen,
        button: -1,
        buttons: 1,
        clientX: x,
        pressure: 0.04,
      });
    }
    fireEvent.pointerMove(marks, {
      ...pen,
      button: -1,
      buttons: 1,
      clientX: 2048,
      pressure: 1,
    });
    fireEvent.pointerUp(marks, {
      ...pen,
      button: 0,
      buttons: 0,
      clientX: 2047,
      pressure: 0,
    });
  });
  fireEvent.click(screen.getByRole("button", { name: "Send comment" }));
  await waitFor(() => expect(state.submit).toHaveBeenCalledOnce());
  const [stroke] = state.encode.mock.calls[0]?.[1] ?? [];
  expect(stroke.points).toHaveLength(2048);
  expect(stroke.width_factors?.at(-1)).toBe(0.4);
});

it("starts a fresh screenshot history after canceling a capture", async () => {
  open(pin);
  const undo = () =>
    screen.getByRole<HTMLButtonElement>("button", { name: "Undo" });
  const redo = () =>
    screen.getByRole<HTMLButtonElement>("button", { name: "Redo" });
  startScreenshot();
  const marks =
    await screen.findByLabelText<HTMLCanvasElement>("Annotation canvas");
  vi.spyOn(marks, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 100, 100),
  );
  marks.setPointerCapture = vi.fn();
  const pen = { pointerId: 13, pointerType: "pen", isPrimary: true, button: 0 };
  fireEvent.pointerDown(marks, { ...pen, clientX: 10, clientY: 20 });
  fireEvent.pointerUp(marks, { ...pen, clientX: 30, clientY: 40 });
  expect(undo().disabled).toBe(false);
  fireEvent.click(undo());
  expect(redo().disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Close annotation" }));
  expect(state.submit).not.toHaveBeenCalled();
  startScreenshot();
  await screen.findByLabelText("Annotation canvas");
  expect(undo().disabled).toBe(true);
  expect(redo().disabled).toBe(true);
});

it.each([false, true])(
  "retries the exact screenshot after a lost response (newer draft=%s)",
  async (newer) => {
    state.submit.mockRejectedValueOnce(new Error("response lost"));
    open(pin);
    const field = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Comment text",
    });
    startScreenshot();
    const marks = await screen.findByLabelText("Annotation canvas");
    vi.spyOn(marks, "getBoundingClientRect").mockReturnValue(
      new DOMRect(5, 10, 200, 400),
    );
    Object.defineProperty(marks, "setPointerCapture", { value: vi.fn() });
    const pointer = {
      pointerId: 7,
      pointerType: "touch",
      isPrimary: true,
      button: 0,
    };
    fireEvent.pointerDown(marks, { ...pointer, clientX: 55, clientY: 110 });
    fireEvent.pointerMove(marks, { ...pointer, clientX: 155, clientY: 310 });
    fireEvent.pointerUp(marks, { ...pointer, clientX: 155, clientY: 310 });
    fireEvent.change(field, { target: { value: "Annotated reply" } });
    fireEvent.click(screen.getByRole("button", { name: "Send comment" }));
    const retry = await screen.findByRole("button", {
      name: "Retry original comment",
    });
    expect(field.value).toBe("Annotated reply");
    expect(screen.getByLabelText("Annotation canvas")).toBe(marks);
    expect(state.encode.mock.calls[0]?.[1][0].points).toEqual([
      [0.25, 0.25],
      [0.75, 0.75],
    ]);
    expect(state.submit).toHaveBeenCalledExactlyOnceWith(
      {
        kind: "append",
        pinId: "pin",
        body: {
          text: "Annotated reply",
          client_message_id: expect.any(String),
          annotation: { png_base64: "saved-png" },
        },
      },
      expect.any(Function),
    );
    if (newer)
      fireEvent.change(field, { target: { value: "New unsent text" } });
    fireEvent.click(retry);
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Retry original comment" }),
      ).toBeNull(),
    );
    expect(state.submit.mock.calls[1]?.[0]).toBe(
      state.submit.mock.calls[0]?.[0],
    );
    expect(state.encode).toHaveBeenCalledOnce();
    expect(state.comment).not.toHaveBeenCalled();
    expect(field.value).toBe(newer ? "New unsent text" : "");
    expect(screen.queryByLabelText("Annotation canvas")).toBe(
      newer ? marks : null,
    );
  },
);

it.each([surface, pin])(
  "sends a metadata-only live mobile view (kind=$kind)",
  async (selection) => {
    const identity = Array.from({ length: 16 }, (_, i) => Number(i % 5 === 0));
    state.view = {
      version: 1,
      css_width: 390,
      css_height: 720,
      raster_width: 780,
      raster_height: 1440,
      ndc_depth: "minus_one_to_one",
      view_matrix: identity,
      projection_matrix: identity,
    };
    open(selection);
    fireEvent.change(screen.getByRole("textbox", { name: "Comment text" }), {
      target: { value: "Mobile viewpoint" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send comment" }));
    await waitFor(() => expect(state.submit).toHaveBeenCalledOnce());
    expect(state.submit.mock.calls[0][0].body).toMatchObject({
      text: "Mobile viewpoint",
      scene_view: state.view,
    });
    expect(state.submit.mock.calls[0][0].body).not.toHaveProperty("annotation");
    expect(state.encode).not.toHaveBeenCalled();
  },
);
