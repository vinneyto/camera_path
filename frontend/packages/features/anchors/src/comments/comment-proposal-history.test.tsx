// @vitest-environment happy-dom
import type {
  CommentProposalVersion,
  CommentProposalVersionsRead,
  CommentThread,
} from "@camera-path/types/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { CommentThreadTimeline } from "./comment-thread-timeline";

const sessionA = "00000000-0000-4000-8000-000000000001";
const sessionB = "00000000-0000-4000-8000-000000000002";
const selection = { kind: "comment", id: "pin-a" } as const;
const initial: CommentProposalVersion = {
  version_id: "old-version",
  message_id: "published",
  number: 1,
  state: "pending",
  summary: "Original authorized summary",
  operations: [
    { op: "update_model", object_id: "cube", changes: { visible: false } },
  ],
  asset_files: [],
  base_scene_revision: 3,
  receipt: null,
  review_token: "reviewed-token-one",
};
const fresh = {
  ...initial,
  review_token: "reviewed-token-two",
};
const thread: CommentThread = {
  pin: {
    id: selection.id,
    text: "Move the cube?",
    status: "not_in_progress",
    scene_object_id: null,
    position: [0, 0, 0],
  },
  messages: [
    {
      id: initial.message_id,
      author_kind: "local_agent",
      text: "Published proposal",
      created_at: null,
      edited_at: null,
      author_id: "editor",
      is_solution: false,
      attachments: [],
      tool_activity: {
        tool: "create_proposal",
        state: "succeeded",
        finished_at: 5,
        proposal_version_id: initial.version_id,
      },
    },
  ],
};

const projectId = "project-a";
let sessionId = sessionA;
const start = vi.fn();
const end = vi.fn();
const apply = vi.fn();
const fetchMock = vi.fn<typeof fetch>();

vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ canEdit: true, sessionId, userId: "editor" }),
}));
vi.mock("@camera-path/store", () => ({
  useProjectId: () => projectId,
  useCameraState: () => ({ cameraMode: "orbit" }),
  useEditorTool: () => ({ activeTool: null }),
  usePlaybackState: () => ({ playing: false }),
  useSceneApplyHandoff: () => null,
  useSceneProposalApplyRecovery: () => [],
  useSceneReviewAvailable: () => true,
  useSceneReviewNotice: () => null,
}));
vi.mock("@camera-path/actions", () => ({
  useEditorActions: () => ({ endSceneReview: end }),
}));
vi.mock("@camera-path/actions/use-comment-proposal-scene-review", () => ({
  useCommentProposalSceneReview: () => {
    const [review, setReview] = useState<{
      intent: {
        selection: typeof selection;
        versionId: string;
        signal: AbortSignal;
      };
      snapshot: { reviewToken: string | null };
      rendered: boolean;
      after: { id: string };
    } | null>(null);
    return {
      review,
      apply,
      start(
        layout: string,
        owner: typeof selection,
        version: CommentProposalVersion,
      ) {
        const controller = new AbortController();
        const intent = {
          selection: owner,
          versionId: version.version_id,
          signal: controller.signal,
        };
        start(layout, owner, version);
        setReview({
          intent,
          snapshot: { reviewToken: version.review_token },
          after: { id: version.version_id },
          rendered: true,
        });
        return () => {
          controller.abort();
          end(intent);
          setReview(null);
        };
      },
    };
  },
}));

const errorText = "Could not refresh proposal history.";
const applyButton = () =>
  screen.getByRole<HTMLButtonElement>("button", { name: "Apply v1" });
const history = (version: CommentProposalVersion, revision = 3) =>
  Response.json({
    scene_revision: revision,
    versions: [version],
  } satisfies CommentProposalVersionsRead);
const failure = (status: number) =>
  Response.json({ detail: "Fixture failure" }, { status });
const queryPath = (project: string, pinId: string) =>
  `/api/v1/projects/${project}/comment-pins/${pinId}/thread/scene-proposals`;

function mount() {
  vi.stubGlobal("fetch", fetchMock);
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity } },
  });
  function ui(owner: { kind: "comment"; id: string } = selection) {
    return (
      <QueryClientProvider client={client}>
        <CommentThreadTimeline
          thread={thread}
          selection={owner}
          layout="desktop"
          disabled={false}
        />
      </QueryClientProvider>
    );
  }
  const view = render(ui());
  return {
    client,
    changeScope: (owner?: Parameters<typeof ui>[0]) => view.rerender(ui(owner)),
    refresh: (response: Response) => {
      fetchMock.mockResolvedValueOnce(response);
      return act(async () => {
        await client.refetchQueries({ type: "active" });
      });
    },
  };
}

function expectReads(scopes: (readonly [string, string, string])[]) {
  expect(
    fetchMock.mock.calls.map(([url, options]) => ({
      url: String(url),
      method: options?.method,
      cache: options?.cache,
      session: new Headers(options?.headers).get(
        "X-Camera-Path-Comment-Session",
      ),
    })),
  ).toEqual(
    scopes.map(([project, pinId, session]) => ({
      url: queryPath(project, pinId),
      method: "GET",
      cache: "no-store",
      session,
    })),
  );
}

function expectNoVersion() {
  expect(screen.queryByRole("button", { name: "Select v1" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Apply v1" })).toBeNull();
  expect(screen.queryByText("Previewing v1 · not saved")).toBeNull();
  expect(screen.queryByText(initial.summary)).toBeNull();
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  sessionId = sessionA;
});

it("does not resurrect denied history or the preview on a failed Retry or reopening, then restores from a fresh 200", async () => {
  fetchMock.mockResolvedValueOnce(history(initial));
  const { client, refresh, changeScope } = mount();
  const scope = [projectId, selection.id, sessionA] as const;
  await screen.findByText("Previewing v1 · not saved");
  expect(start).toHaveBeenCalledExactlyOnceWith("desktop", selection, initial);
  expect(applyButton().disabled).toBe(false);

  await refresh(failure(401));
  await screen.findByText(errorText);
  expectNoVersion();
  expect(end).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      selection,
      versionId: initial.version_id,
      signal: expect.objectContaining({ aborted: true }),
    }),
  );

  const held = Promise.withResolvers<Response>();
  fetchMock.mockReturnValueOnce(held.promise);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expectReads([scope, scope, scope]);
  expectNoVersion();
  await act(async () => held.resolve(failure(503)));
  await waitFor(() =>
    expect(
      client.getQueryState([queryPath(projectId, selection.id), sessionA])
        ?.error,
    ).toMatchObject({ status: 503 }),
  );
  expectNoVersion();
  expect(start).toHaveBeenCalledOnce();
  expect(apply).not.toHaveBeenCalled();

  sessionId = sessionB;
  const replacement = Promise.withResolvers<Response>();
  fetchMock.mockReturnValueOnce(replacement.promise);
  changeScope();
  expectNoVersion();
  await act(async () => replacement.resolve(history(initial)));
  await screen.findByText("Previewing v1 · not saved");
  expect(start).toHaveBeenLastCalledWith("desktop", selection, initial);

  sessionId = sessionA;
  fetchMock.mockResolvedValueOnce(failure(503));
  changeScope();
  expectNoVersion();
  await screen.findByText(errorText);
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expectNoVersion();
  expect(start).toHaveBeenCalledTimes(2);

  fetchMock.mockResolvedValueOnce(history(fresh, 4));
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByText("Previewing v1 · not saved");
  expect(start).toHaveBeenCalledTimes(3);
  expect(start).toHaveBeenLastCalledWith("desktop", selection, fresh);
  expect(applyButton().disabled).toBe(false);
  expectReads([
    scope,
    scope,
    scope,
    [projectId, selection.id, sessionB],
    scope,
    scope,
  ]);
});

it("retains an already mounted preview on 503 without Apply, and retires it when the owner changes", async () => {
  fetchMock.mockResolvedValueOnce(history(initial));
  const { refresh, changeScope } = mount();
  await screen.findByText("Previewing v1 · not saved");
  expect(applyButton().disabled).toBe(false);
  await refresh(failure(503));
  await screen.findByText(errorText);
  expect(screen.getByText(initial.summary)).toBeTruthy();
  expect(screen.getByText("Previewing v1 · not saved")).toBeTruthy();
  expect(applyButton().disabled).toBe(true);
  fireEvent.click(applyButton());
  expect(apply).not.toHaveBeenCalled();
  expect(end).not.toHaveBeenCalled();

  await refresh(history(initial));
  await waitFor(() => expect(applyButton().disabled).toBe(false));
  expect(start).toHaveBeenCalledExactlyOnceWith("desktop", selection, initial);

  const next = { kind: "comment", id: "pin-b" } as const;
  fetchMock.mockResolvedValueOnce(failure(503));
  changeScope(next);
  expectNoVersion();
  await screen.findByText(errorText);
  expectNoVersion();
  expect(end).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledOnce();
  expectReads([
    [projectId, selection.id, sessionA],
    [projectId, selection.id, sessionA],
    [projectId, selection.id, sessionA],
    [projectId, next.id, sessionA],
  ]);
});
