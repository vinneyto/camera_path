// @vitest-environment happy-dom
import type { CommentThread } from "@camera-path/types/api";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { CommentHistory } from "./comment-history";

vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ userId: "editor" }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const original =
  "/api/v1/projects/p/comment-pins/a/thread/messages/a/annotation";
const thumbnail = `${original}?thumbnail=true`;
const screenshot = { image_url: original, thumbnail_url: thumbnail };
const thread: CommentThread = JSON.parse(
  JSON.stringify({
    pin: { id: "a", text: "Saved comment", status: "done" },
    messages: [{ id: "a", text: "Saved comment", annotation: screenshot }],
  }),
);

it("opens the authorized original from a legacy thumbnail and keeps loading and error distinct", () => {
  vi.stubGlobal("visualViewport", undefined);
  render(<CommentHistory thread={thread} />);
  expect(screen.getByRole("img").getAttribute("src")).toBe(thumbnail);
  expect(document.querySelector(`img[src='${original}']`)).toBeNull();
  const trigger = screen.getByRole("button", { name: "Open scene annotation" });
  expect(trigger.getAttribute("type")).toBe("button");
  fireEvent.click(trigger);
  const preview = screen.getByRole("dialog", { name: "Scene annotation" });
  const contents = within(preview);
  expect(preview.getAttribute("style")).toBeNull();
  expect(contents.getByRole("status").textContent).toBe("Loading image…");
  expect(
    contents.queryByRole("region", { name: "Comment caption" }),
  ).toBeNull();
  const image = preview.querySelector("img");
  expect(image?.getAttribute("src")).toBe(original);
  fireEvent.error(image!);
  expect(within(preview).getByRole("alert").textContent).toBe(
    "Could not load the image.",
  );
  expect(within(preview).queryByRole("status")).toBeNull();
  expect(
    contents.queryByRole("region", { name: "Comment caption" }),
  ).toBeNull();
  fireEvent.click(within(preview).getByRole("button", { name: "Close image" }));
  expect(preview.isConnected).toBe(false);
  fireEvent.click(trigger);
  expect(screen.getByRole("status").textContent).toBe("Loading image…");
});

it.each(["", " \t\n\u00a0 "])(
  "leaves no caption on a loaded screenshot with blank text (%j)",
  (text) => {
    render(
      <CommentHistory
        thread={{ ...thread, messages: [{ ...thread.messages[0], text }] }}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Open scene annotation" }),
    );
    const dialog = within(
      screen.getByRole("dialog", { name: "Scene annotation" }),
    );
    fireEvent.load(dialog.getByRole("img", { hidden: true }));
    expect(dialog.getByRole("img")).toBeTruthy();
    expect(
      dialog.queryByRole("region", { name: "Comment caption" }),
    ).toBeNull();
    const close = dialog.getByRole("button", { name: "Close image" });
    fireEvent.keyDown(close, { key: "Tab" });
    expect(document.activeElement).toBe(close);
  },
);

it("contains Escape in the portaled dialog and restores focus without touching the thread", () => {
  const closeThread = vi.fn();
  const longText = `  First line\n\n${"A deliberately long middle line. ".repeat(75)}\nLast line  `;
  const currentThread: CommentThread = JSON.parse(
    JSON.stringify({
      ...thread,
      messages: [
        {
          ...thread.messages[0],
          text: longText,
          annotation: null,
          attachments: [{ ...screenshot, kind: "screenshot" }],
        },
      ],
    }),
  );
  const { unmount } = render(
    <StrictMode>
      <section
        role="dialog"
        aria-label="Comment pin"
        onKeyDown={(event) => {
          if (event.key === "Escape") closeThread();
        }}
      >
        <CommentHistory thread={currentThread} compact />
        <textarea aria-label="Draft" defaultValue="Unsent reply" />
      </section>
    </StrictMode>,
  );
  const trigger = screen.getByRole("button", { name: "Open scene annotation" });
  const history = screen.getByLabelText("Comment history");
  history.scrollTop = 42;
  fireEvent.click(trigger);
  const preview = screen.getByRole<HTMLDialogElement>("dialog", {
    name: "Scene annotation",
  });
  expect(preview.open).toBe(true);
  expect(preview.parentElement).toBe(document.body);
  const closeImage = within(preview).getByRole("button", {
    name: "Close image",
  });
  expect(document.activeElement).toBe(closeImage);
  fireEvent.load(preview.querySelector("img")!);
  expect(within(preview).getByRole("img").getAttribute("src")).toBe(original);
  const caption = within(preview).getByRole("region", {
    name: "Comment caption",
  });
  expect(caption.textContent).toBe(longText);
  expect(fireEvent.keyDown(closeImage, { key: "Tab", shiftKey: true })).toBe(
    false,
  );
  expect(document.activeElement).toBe(caption);
  expect(fireEvent.keyDown(caption, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(closeImage);
  fireEvent.keyDown(closeImage, { key: "Tab" });
  expect(document.activeElement).toBe(caption);
  fireEvent.keyDown(caption, { key: "Escape" });
  expect(closeThread).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(trigger);
  fireEvent.keyDown(trigger, { key: "Escape", repeat: true });
  expect(closeThread).not.toHaveBeenCalled();
  expect(history.scrollTop).toBe(42);
  expect(
    screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Draft" }).value,
  ).toBe("Unsent reply");
  expect(preview.open).toBe(false);
  fireEvent.click(trigger);
  const reopened = screen.getByRole<HTMLDialogElement>("dialog", {
    name: "Scene annotation",
  });
  unmount();
  expect(reopened.open).toBe(false);
  expect(reopened.isConnected).toBe(false);
});

it("dismisses only when a pointer presses and physically releases on the backdrop", () => {
  render(<CommentHistory thread={thread} />);
  const trigger = screen.getByRole("button", { name: "Open scene annotation" });
  fireEvent.click(trigger);
  const preview = screen.getByRole("dialog", { name: "Scene annotation" });
  const image = preview.querySelector("img")!;
  fireEvent.load(image);
  const hit = vi.spyOn(preview.ownerDocument, "elementFromPoint");
  const pointer = { pointerId: 7, pointerType: "touch", isPrimary: true };
  const clickBackdrop = () => fireEvent.click(preview, { detail: 1 });

  hit.mockReturnValue(preview);
  fireEvent.pointerDown(image, pointer);
  fireEvent.pointerUp(preview, pointer);
  clickBackdrop();
  expect(preview.isConnected).toBe(true);

  // Implicit touch capture reports the dialog even when the image is hit.
  fireEvent.pointerDown(preview, pointer);
  hit.mockReturnValue(image);
  fireEvent.pointerUp(preview, { ...pointer, clientX: 230, clientY: 285 });
  expect(hit).toHaveBeenLastCalledWith(230, 285);
  clickBackdrop();
  expect(preview.isConnected).toBe(true);

  hit.mockReturnValue(preview);
  fireEvent.pointerDown(preview, pointer);
  fireEvent.pointerUp(preview, pointer);
  clickBackdrop();
  expect(preview.isConnected).toBe(false);
  expect(document.activeElement).toBe(trigger);
});

it("only accepts a click from the completed primary backdrop sequence", () => {
  render(<CommentHistory thread={thread} />);
  fireEvent.click(
    screen.getByRole("button", { name: "Open scene annotation" }),
  );
  const preview = screen.getByRole("dialog", { name: "Scene annotation" });
  vi.spyOn(preview.ownerDocument, "elementFromPoint").mockReturnValue(preview);
  const pointer = { pointerId: 7, pointerType: "touch", isPrimary: true };
  const other = { ...pointer, pointerId: 8, isPrimary: false };
  const click = (pointerId: number) => {
    fireEvent(
      preview,
      new PointerEvent("click", { bubbles: true, detail: 1, pointerId }),
    );
  };

  fireEvent.pointerDown(preview, pointer);
  click(pointer.pointerId);
  expect(preview.isConnected).toBe(true);

  fireEvent.pointerDown(preview, pointer);
  fireEvent.pointerUp(preview, other);
  click(pointer.pointerId);
  expect(preview.isConnected).toBe(true);

  fireEvent.pointerDown(preview, pointer);
  fireEvent.pointerUp(preview, pointer);
  click(other.pointerId);
  expect(preview.isConnected).toBe(true);

  fireEvent.pointerDown(preview, pointer);
  fireEvent.pointerCancel(preview, pointer);
  click(pointer.pointerId);
  expect(preview.isConnected).toBe(true);

  fireEvent.pointerDown(preview, pointer);
  fireEvent.pointerDown(preview, other);
  fireEvent.pointerUp(preview, pointer);
  click(pointer.pointerId);
  expect(preview.isConnected).toBe(true);

  fireEvent.pointerDown(preview, pointer);
  fireEvent.pointerUp(preview, pointer);
  click(pointer.pointerId);
  expect(preview.isConnected).toBe(false);
});

it("tracks the visible viewport until the lightbox closes", () => {
  const viewport = Object.assign(new EventTarget(), {
    offsetLeft: 52,
    offsetTop: 140,
    width: 160,
    height: 320,
  });
  vi.stubGlobal("visualViewport", viewport);
  render(<CommentHistory thread={thread} />);
  fireEvent.click(
    screen.getByRole("button", { name: "Open scene annotation" }),
  );
  const preview = screen.getByRole<HTMLDialogElement>("dialog", {
    name: "Scene annotation",
  });
  expect(preview.style).toMatchObject({
    left: "52px",
    top: "140px",
    width: "160px",
    height: "320px",
  });

  viewport.offsetLeft = 0;
  viewport.offsetTop = 90;
  viewport.dispatchEvent(new Event("scroll"));
  expect(preview.style).toMatchObject({ left: "0px", top: "90px" });

  viewport.width = 320;
  viewport.height = 160;
  viewport.dispatchEvent(new Event("resize"));
  expect(preview.style).toMatchObject({ width: "320px", height: "160px" });

  fireEvent.click(within(preview).getByRole("button", { name: "Close image" }));
  viewport.offsetTop = 100;
  viewport.width = 300;
  viewport.dispatchEvent(new Event("scroll"));
  viewport.dispatchEvent(new Event("resize"));
  expect(preview.style).toMatchObject({ top: "90px", width: "320px" });
});
