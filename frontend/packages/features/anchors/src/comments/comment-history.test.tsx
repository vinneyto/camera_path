// @vitest-environment happy-dom
import type {
  CommentThread,
  CommentThreadMessage,
} from "@camera-path/types/api";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { CommentHistory } from "./comment-history";

afterEach(cleanup);

it("distinguishes only approved agent messages, without changing history order or solution labels", () => {
  const message = (
    id: string,
    extra: Partial<CommentThreadMessage> = {},
  ): CommentThreadMessage => ({
    id,
    text: id,
    created_at: null,
    edited_at: null,
    is_solution: false,
    author_id: null,
    attachments: [],
    ...extra,
  });
  const thread: CommentThread = {
    pin: {
      id: "first",
      position: [0, 0, 0],
      text: "first",
      status: "done",
      scene_object_id: null,
    },
    messages: [
      message("first"),
      message("agent", { author_kind: "local_agent" }),
      message("human solution", { author_kind: null, is_solution: true }),
      message("agent solution", {
        author_kind: "local_agent",
        is_solution: true,
      }),
    ],
  };
  render(<CommentHistory thread={thread} compact />);
  const items = within(screen.getByLabelText("Comment history")).getAllByRole(
    "listitem",
  );
  expect(items.map((item) => item.textContent)).toEqual([
    "first",
    "Agentagent",
    "Solutionhuman solution",
    "AgentSolutionagent solution",
  ]);
  for (const index of [0, 2]) {
    expect(items[index].classList.contains("ml-3")).toBe(true);
    expect(items[index].classList.contains("bg-ring/10")).toBe(true);
    expect(within(items[index]).queryByText("Agent")).toBeNull();
  }
  for (const index of [1, 3]) {
    expect(items[index].classList.contains("mr-3")).toBe(true);
    expect(items[index].classList.contains("bg-muted/50")).toBe(true);
    expect(within(items[index]).getByText("Agent")).toBeTruthy();
  }
});
