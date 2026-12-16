// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Input } from "./input";
import { Textarea } from "./textarea";
import { MessageComposer } from "./message-composer";

afterEach(cleanup);

it("uses the same accent border and contiguous ring for shared fields", () => {
  render(
    <>
      <Input aria-label="Input" />
      <Textarea aria-label="Textarea" />
    </>,
  );
  for (const label of ["Input", "Textarea"]) {
    const field = screen.getByRole("textbox", { name: label });
    expect(field.classList).toContain("focus:border-ring");
    expect(field.classList).toContain("focus:ring-2");
    expect(field.classList).toContain("focus:ring-ring");
    expect(field.classList).toContain("focus:outline-hidden");
    expect(field.className).not.toContain("ring-offset");
    expect(field.className).not.toContain("outline-foreground");
  }
});

it("gives the composer wrapper sole ownership of the focus indicator", () => {
  render(
    <MessageComposer
      message=""
      disabled={false}
      label="Reply"
      placeholder="Reply to this pin…"
      onChange={vi.fn()}
      onSubmit={vi.fn()}
    />,
  );
  const field = screen.getByRole("textbox", { name: "Reply" });
  expect(field.classList).toContain("focus:ring-0");
  expect(field.classList).toContain("focus:outline-none");
  expect(field.parentElement?.classList).toContain("focus-within:border-ring");
  expect(field.parentElement?.classList).toContain("focus-within:ring-ring");
  expect(field.parentElement?.classList).toContain(
    "focus-within:outline-hidden",
  );
  expect(field.parentElement?.className).not.toContain("outline-foreground");
});
