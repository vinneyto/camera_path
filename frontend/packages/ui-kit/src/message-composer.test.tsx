// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef, type FormEvent } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { MessageComposer } from "./message-composer";

const defaults = {
  message: "Hello",
  disabled: false,
  label: "Draft",
  placeholder: "Type here",
  onChange: vi.fn(),
  onSubmit: vi.fn((event: FormEvent<HTMLFormElement>) =>
    event.preventDefault(),
  ),
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("renders optional icon buttons in order without submitting the form", () => {
  const first = vi.fn();
  const second = vi.fn();
  const { rerender } = render(
    <MessageComposer
      {...defaults}
      actions={[
        { id: "attach", label: "Attach", icon: <svg />, onClick: first },
        {
          id: "record",
          label: "Record",
          icon: <svg />,
          disabled: true,
          onClick: second,
        },
      ]}
    />,
  );
  const buttons = screen.getAllByRole("button");
  expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
    "Attach",
    "Record",
    "Send message",
  ]);
  expect(buttons[0].querySelector('[aria-hidden="true"] svg')).not.toBeNull();
  fireEvent.click(buttons[0]);
  expect(first).toHaveBeenCalledOnce();
  expect((buttons[1] as HTMLButtonElement).disabled).toBe(true);
  expect(defaults.onSubmit).not.toHaveBeenCalled();
  fireEvent.click(buttons[2]);
  expect(defaults.onSubmit).toHaveBeenCalledOnce();

  rerender(<MessageComposer {...defaults} sendLabel="Send comment" />);
  expect(screen.getAllByRole("button")).toEqual([
    screen.getByRole("button", { name: "Send comment" }),
  ]);
});

it("exposes the actual textarea for focus, preserves the limit, and lets Enter insert a newline by default", () => {
  const ref = createRef<HTMLTextAreaElement>();
  render(
    <MessageComposer
      {...defaults}
      message="  "
      inputRef={ref}
      maxLength={2000}
      sendLabel="Send comment"
    />,
  );
  const textbox = screen.getByRole("textbox", { name: "Draft" });
  expect(ref.current).toBe(textbox);
  expect((textbox as HTMLTextAreaElement).maxLength).toBe(2000);
  expect(textbox.getAttribute("rows")).toBe("1");
  expect(fireEvent.keyDown(textbox, { key: "Enter" })).toBe(true);
  expect(defaults.onSubmit).not.toHaveBeenCalled();
  expect(
    (screen.getByRole("button", { name: "Send comment" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});

it("opts into a leading inline action and circular Send without changing form semantics", () => {
  const { rerender } = render(
    <MessageComposer
      {...defaults}
      splitControls
      inlineActions={<button type="button">Attach</button>}
      actions={[
        { id: "cancel", label: "Cancel", icon: <svg />, onClick: vi.fn() },
      ]}
      sendLabel="Send comment"
      sendDisabled
    />,
  );
  const attach = screen.getByRole("button", { name: "Attach" });
  const cancel = screen.getByRole("button", { name: "Cancel" });
  const send = screen.getByRole<HTMLButtonElement>("button", {
    name: "Send comment",
  });
  expect(attach.parentElement?.classList.contains("mr-auto")).toBe(true);
  expect(attach.parentElement?.nextElementSibling).toBe(cancel);
  expect(cancel.nextElementSibling).toBe(send);
  expect(send.classList.contains("rounded-full")).toBe(true);
  expect(send.type).toBe("submit");
  expect(send.disabled).toBe(true);
  fireEvent.click(attach);
  fireEvent.click(send);
  expect(defaults.onSubmit).not.toHaveBeenCalled();

  rerender(<MessageComposer {...defaults} splitControls />);
  expect(send).toBe(screen.getByRole("button", { name: "Send message" }));
  expect(send.disabled).toBe(false);
  expect(screen.getAllByRole("button")).toEqual([send]);
  fireEvent.click(send);
  expect(defaults.onSubmit).toHaveBeenCalledOnce();

  rerender(<MessageComposer {...defaults} />);
  expect(send.classList.contains("rounded-full")).toBe(false);
});

it("lets chat submit on Enter without submitting Shift+Enter or an IME confirmation", () => {
  render(<MessageComposer {...defaults} submitOnEnter />);
  const textbox = screen.getByRole("textbox");
  expect(fireEvent.keyDown(textbox, { key: "Enter", shiftKey: true })).toBe(
    true,
  );
  expect(fireEvent.keyDown(textbox, { key: "Enter", isComposing: true })).toBe(
    true,
  );
  expect(fireEvent.keyDown(textbox, { key: "Enter" })).toBe(false);
  expect(defaults.onSubmit).toHaveBeenCalledOnce();
});
