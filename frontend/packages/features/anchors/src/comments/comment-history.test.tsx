// @vitest-environment happy-dom
import type {
  CommentThread,
  CommentThreadMessage,
} from "@camera-path/types/api";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CommentHistory } from "./comment-history";

const identity = vi.hoisted(() => ({
  userId: null as string | null,
  username: "display-name",
}));
vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => identity,
}));

afterEach(cleanup);

it("keeps originals beside the screenshot, with only authorized raster thumbnails", () => {
  const image = "/api/v1/library/asset/files/main/original";
  const pdf = "/api/v1/library/pdf/files/main/original";
  const file = (id: string, url: string) => ({
    library_asset_id: id,
    library_file_id: "main",
    filename: `${id}.png`,
    media_type: "image/png" as const,
    size_bytes: 10,
    download_url: url,
    thumbnail_url: `${url}?thumbnail=true`,
  });
  const thread: CommentThread = {
    pin: {
      id: "first",
      position: [0, 0, 0],
      text: "Note",
      scene_object_id: null,
      status: "done",
    },
    messages: [
      {
        id: "first",
        text: "Note",
        created_at: null,
        edited_at: null,
        author_id: null,
        is_solution: false,
        attachments: [],
        file_attachments: [
          file("asset", image),
          {
            ...file("pdf", pdf),
            filename: "notes.pdf",
            media_type: "application/pdf",
          },
          file(
            "foreign",
            "//elsewhere.example/api/v1/library/foreign/files/main/original",
          ),
        ],
      },
    ],
  };
  // Match a legacy screenshot response rather than constructing replay metadata.
  const [message] = thread.messages;
  Object.assign(message, {
    attachments: [{ thumbnail_url: "/thumbnail", image_url: "/annotation" }],
  });
  render(<CommentHistory thread={thread} />);
  expect(screen.getByRole("img", { name: "Scene annotation" })).toBeTruthy();
  const preview = screen.getByRole("img", { name: "asset.png preview" });
  expect(preview.getAttribute("src")).toBe(`${image}?thumbnail=true`);
  expect(screen.getAllByRole("img")).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "Open asset.png" }));
  const original = document.querySelector("dialog img");
  expect(original?.getAttribute("src")).toBe(image);
  fireEvent.click(screen.getByRole("button", { name: "Close image" }));
  expect(screen.queryByRole("button", { name: "Open notes.pdf" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Open foreign.png" })).toBeNull();
  const download = screen.getByRole("link", { name: "Download notes.pdf" });
  expect(download.getAttribute("href")).toBe(pdf);
  expect(download.hasAttribute("download")).toBe(true);
  expect(
    screen.queryByRole("link", { name: "Download foreign.png" }),
  ).toBeNull();
  fireEvent.error(preview);
  expect(screen.queryByRole("img", { name: "asset.png preview" })).toBeNull();
  expect(
    screen
      .getByRole("link", { name: "Download asset.png" })
      .getAttribute("href"),
  ).toBe(image);
});

it("renders comments and their screenshots when the deployed API omits attachments", () => {
  const legacyThread = {
    pin: {
      id: "first",
      position: [0, 0, 0],
      text: "Old comment",
      status: "done",
      scene_object_id: null,
    },
    messages: [
      {
        id: "first",
        text: "Old comment",
        created_at: null,
        edited_at: null,
        is_solution: false,
        annotation: {
          thumbnail_url: "/api/legacy-thumbnail",
          image_url: "/api/legacy-annotation",
        },
      },
      { id: "reply", text: "Old reply", is_solution: false },
    ],
  };
  const thread: CommentThread = JSON.parse(JSON.stringify(legacyThread));
  const { rerender } = render(<CommentHistory thread={thread} compact />);
  expect(screen.getByText("Old comment")).toBeTruthy();
  expect(screen.getByText("Old reply")).toBeTruthy();
  expect(screen.getByRole("img").getAttribute("src")).toBe(
    "/api/legacy-thumbnail",
  );

  // Once the API sends an empty list, it is authoritative.
  const current = {
    ...thread,
    messages: thread.messages.map((message) => ({
      ...message,
      attachments: [],
    })),
  };
  rerender(<CommentHistory thread={current} compact />);
  expect(screen.queryByRole("img")).toBeNull();
});

it("aligns only the viewer's human messages to the right, preserving history order and labels", () => {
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
  const thread = {
    pin: {
      id: "first",
      position: [0, 0, 0],
      text: "first",
      status: "done",
      scene_object_id: null,
    },
    messages: [
      message("first", { author_id: "editor-123" }),
      message("agent", { author_kind: "local_agent", author_id: "editor-123" }),
      message("other case", { author_id: "Editor-123" }),
      message("username match", { author_id: "display-name" }),
      message("human solution", { author_id: null, is_solution: true }),
      message("agent solution", {
        author_kind: "local_agent",
        author_id: "editor-123",
        is_solution: true,
      }),
    ],
  } satisfies CommentThread;
  identity.userId = "editor-123";
  const { rerender } = render(<CommentHistory thread={thread} compact />);
  const items = within(screen.getByLabelText("Comment history")).getAllByRole(
    "listitem",
  );
  expect(items.map((item) => item.textContent)).toEqual([
    "first",
    "Agentagent",
    "other case",
    "username match",
    "Solutionhuman solution",
    "AgentSolutionagent solution",
  ]);
  expect(items[0].classList.contains("ml-3")).toBe(true);
  expect(items[0].classList.contains("bg-ring/10")).toBe(true);
  expect(items.slice(1).every((item) => item.classList.contains("mr-3"))).toBe(
    true,
  );

  identity.userId = null;
  rerender(<CommentHistory thread={thread} compact />);
  expect(items.every((item) => item.classList.contains("mr-3"))).toBe(true);
});
