// @vitest-environment happy-dom
import type {
  CommentThread,
  CommentThreadMessage,
  PublicCommentThread,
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

it("distinguishes actual tool outcomes from agent dialogue and links only the committed version", () => {
  const note: CommentThreadMessage = {
    id: "pin",
    text: "Could we move the cube?",
    created_at: null,
    edited_at: null,
    author_id: "editor",
    is_solution: false,
    attachments: [],
  };
  const thread: CommentThread = {
    pin: {
      id: "pin",
      text: note.text,
      status: "not_in_progress",
      scene_object_id: null,
      position: [0, 0, 0],
    },
    messages: [
      note,
      {
        ...note,
        id: "agent",
        author_kind: "local_agent",
        text: "Which cube?",
      },
      {
        ...note,
        id: "read",
        author_kind: "local_agent",
        text: "Inspecting scene",
        tool_activity: {
          tool: "read_scene",
          state: "started",
          finished_at: null,
          proposal_version_id: null,
        },
      },
      {
        ...note,
        id: "fail",
        author_kind: "local_agent",
        text: "Proposal was not published",
        tool_activity: {
          tool: "create_proposal",
          state: "failed",
          finished_at: 4,
          proposal_version_id: null,
        },
      },
      {
        ...note,
        id: "published",
        author_kind: "local_agent",
        text: "Published proposal",
        tool_activity: {
          tool: "create_proposal",
          state: "succeeded",
          finished_at: 5,
          proposal_version_id: "v1",
        },
      },
    ],
  };
  const plain = { ...thread, messages: thread.messages.slice(0, 2) };
  const { rerender } = render(<CommentHistory thread={plain} />);
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(screen.queryByText("Waiting for an agent.")).toBeNull();
  rerender(
    <CommentHistory
      thread={thread}
      renderProposal={(versionId, messageId) => (
        <span>
          {versionId}:{messageId}
        </span>
      )}
    />,
  );
  expect(screen.getByText("Which cube?").closest("li")?.textContent).toBe(
    "AgentWhich cube?",
  );
  const entries = screen.getAllByRole("listitem");
  expect(
    entries
      .slice(2, 5)
      .map((item) =>
        item
          .querySelector("[data-tool-state]")
          ?.getAttribute("data-tool-state"),
      ),
  ).toEqual(["started", "failed", "succeeded"]);
  expect(screen.getByText("v1:published")).toBeTruthy();
  expect(screen.queryByText("Waiting for an agent.")).toBeNull();
  const publicThread: PublicCommentThread = {
    pin: thread.pin,
    messages: plain.messages.map(
      ({ id, text, is_solution, created_at, edited_at, author_kind }) => ({
        id,
        text,
        is_solution,
        created_at,
        edited_at,
        author_kind: author_kind ?? null,
        attachments: [],
        file_attachments: [],
        linked_project: null,
      }),
    ),
  };
  const renderPublicProposal = vi.fn();
  rerender(
    <CommentHistory
      thread={publicThread}
      publicProjectId="project"
      renderProposal={renderPublicProposal}
    />,
  );
  expect(screen.queryByText("Published proposal")).toBeNull();
  expect(screen.getByText("Which cube?").closest("li")?.textContent).toBe(
    "AgentWhich cube?",
  );
  expect(screen.queryByText("Waiting for an agent.")).toBeNull();
  expect(document.querySelector("[data-tool-state]")).toBeNull();
  expect(screen.queryByText("v1:published")).toBeNull();
  expect(renderPublicProposal).not.toHaveBeenCalled();
});

it("keeps public workflow status and treats unattributed legacy replies as ordinary notes", () => {
  const thread: PublicCommentThread = {
    pin: {
      id: "pin",
      text: "Note",
      status: "not_in_progress",
      scene_object_id: null,
      position: [0, 0, 0],
    },
    messages: [
      {
        id: "pin",
        text: "Note",
        author_kind: null,
        created_at: null,
        edited_at: null,
        is_solution: false,
        attachments: [],
        file_attachments: [],
        linked_project: null,
      },
    ],
  };
  const { rerender } = render(
    <CommentHistory thread={thread} publicProjectId="project" />,
  );
  expect(screen.getByText("Waiting for an agent.")).toBeTruthy();
  Object.assign(thread.pin, { status: "in_progress" });
  rerender(<CommentHistory thread={thread} publicProjectId="project" />);
  expect(screen.getByText("An agent is working on this.")).toBeTruthy();
  Object.assign(thread.pin, { status: "done" });
  rerender(<CommentHistory thread={thread} publicProjectId="project" />);
  expect(screen.queryByText("An agent is working on this.")).toBeNull();
  expect(screen.queryByText("Waiting for an agent.")).toBeNull();
});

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
    attachments: [{ thumbnail_url: "/annotation", image_url: "/original" }],
  });
  render(<CommentHistory thread={thread} />);
  expect(screen.getByRole("img", { name: "Scene annotation" })).toBeTruthy();
  const preview = screen.getByRole("img", { name: "asset.png preview" });
  expect(preview.getAttribute("src")).toBe(`${image}?thumbnail=true`);
  expect(screen.getAllByRole("img")).toHaveLength(2);
  const download = screen.getByRole("link", { name: "Download notes.pdf" });
  expect(download.getAttribute("href")).toBe(pdf);
  expect(download.hasAttribute("download")).toBe(true);
  expect(
    screen.queryByRole("link", { name: "Download foreign.png" }),
  ).toBeNull();
  fireEvent.click(preview);
  const dialog = screen.getByRole("dialog", { name: "asset.png preview" });
  expect(
    within(dialog).getByRole("img", { hidden: true }).getAttribute("src"),
  ).toBe(image);
  fireEvent.click(within(dialog).getByRole("button", { name: "Close image" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("region", { name: "Comment caption" })).toBeNull();
  fireEvent.error(preview);
  expect(screen.queryByRole("img", { name: "asset.png preview" })).toBeNull();
  expect(
    screen
      .getByRole("link", { name: "Download asset.png" })
      .getAttribute("href"),
  ).toBe(image);
});

it.each(["forward", "reverse"])(
  "shows the containing screenshot message, not the pin summary (%s order)",
  (order) => {
    const texts = [
      "Saved first message",
      "First reply\nKeep this edge; <mark> is literal text.",
      "Second reply — оставьте мост",
    ];
    const thread: CommentThread = {
      pin: {
        id: "first",
        text: "Different pin summary",
        position: [0, 0, 0],
        scene_object_id: null,
        status: "done",
      },
      messages: texts.map((text, index) => {
        const id = index === 0 ? "first" : `reply-${index}`;
        const image_url = `/api/v1/projects/p/comment-pins/first/thread/messages/${id}/annotation`;
        return {
          id,
          text,
          created_at: null,
          edited_at: null,
          is_solution: false,
          author_id: null,
          attachments: [
            {
              kind: "screenshot",
              version: 1,
              image_url,
              thumbnail_url: `${image_url}?thumbnail=true`,
              library_asset_id: `image-${id}`,
              css_width: 800,
              css_height: 600,
              raster_width: 800,
              raster_height: 600,
              ndc_depth: "minus_one_to_one",
              projection_matrix: [],
              view_matrix: [],
              strokes: [],
            },
          ],
        };
      }),
    };
    render(
      <CommentHistory
        thread={thread}
        editFirstNote={() => <div>Unsent edit of the first message</div>}
      />,
    );
    const triggers = screen.getAllByRole("button", {
      name: "Open scene annotation",
    });
    const indices = order === "forward" ? [1, 2, 0] : [2, 1, 0];

    for (const index of indices) {
      fireEvent.click(triggers[index]);
      const dialog = within(
        screen.getByRole("dialog", { name: "Scene annotation" }),
      );
      const image = dialog.getByRole("img", { hidden: true });
      expect(image.getAttribute("src")).toBe(
        thread.messages[index].attachments[0].image_url,
      );
      fireEvent.load(image);
      expect(
        dialog.getByRole("region", { name: "Comment caption" }).textContent,
      ).toBe(texts[index]);
      fireEvent.click(dialog.getByRole("button", { name: "Close image" }));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(triggers[index]);
    }
  },
);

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
        annotation: { thumbnail_url: "/api/legacy-thumbnail" },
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
