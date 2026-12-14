// @vitest-environment happy-dom
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import {
  forgetProjectRevision,
  rememberProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { projectKeys } from "@camera-path/api/project/project-keys";
import { useProjectUpdates } from "@camera-path/api/project/use-project-updates";
import { ViewportProvider } from "@camera-path/scene-runtime/viewport/viewport-provider";
import {
  createEditorStore,
  EditorStoreProvider,
  ResourceScopeProvider,
} from "@camera-path/store";
import type {
  CommentPin,
  CommentThread,
  CommentThreadMessage,
  CommentThreadSubmission,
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
import { afterEach, expect, it, vi } from "vitest";
import { DesktopCommentOverlay } from "./desktop-comment-overlay";

const identity = vi.hoisted(() => ({ canEdit: true }));
vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => identity,
}));
vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => false,
}));

const projectId = "thread-project";
const root = `/api/v1/projects/${projectId}`;
const pinsUrl = `${root}/comment-pins`;
const pinA: CommentPin = { id: "pin-a", position: [1, 0, 0], text: "Note A" };
const pinB: CommentPin = { id: "pin-b", position: [2, 0, 0], text: "Note B" };
const testClients: QueryClient[] = [];

function message(id: string, text: string): CommentThreadMessage {
  return {
    id,
    text,
    created_at: null,
    edited_at: null,
  };
}

class TestEventSource extends EventTarget {
  static current: TestEventSource;
  constructor() {
    super();
    TestEventSource.current = this;
  }
  revision(revision: number) {
    this.dispatchEvent(
      new MessageEvent("project-revision", {
        data: JSON.stringify({ revision }),
      }),
    );
  }
  close() {}
}

function Scene() {
  useProjectUpdates(projectId, true);
  return <DesktopCommentOverlay />;
}

function setup() {
  let revision = 4;
  let nextError: "network" | "server" | "stale" | "missing" | undefined;
  const threads = new Map<string, CommentThread>([
    [
      pinA.id,
      {
        pin: pinA,
        messages: [
          message("msg-a", pinA.text),
          message("reply-a", "Editor reply A"),
        ],
      },
    ],
    [
      pinB.id,
      {
        pin: pinB,
        messages: [
          message("msg-b", pinB.text),
          message("reply-b", "Editor reply B"),
        ],
      },
    ],
  ]);
  const submission = new Map<string, CommentThreadSubmission>();
  const writes: {
    url: string;
    revision: string | null;
    body: {
      text: string;
      position?: number[];
      client_message_id: string;
    };
  }[] = [];
  const reads: string[] = [];
  function json(body: unknown, status = 200) {
    return Response.json(body, { status, headers: { ETag: `"${revision}"` } });
  }
  vi.stubGlobal("EventSource", TestEventSource);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, options: RequestInit) => {
      if (options.method === "GET") {
        reads.push(input);
        if (input === pinsUrl)
          return json([...threads.values()].map(({ pin }) => pin));
        if (input === root) return json({ id: projectId, revision });
        const pinId = input.match(/\/comment-pins\/([^/]+)\/thread$/)?.[1];
        if (pinId && threads.has(pinId)) return json(threads.get(pinId));
      }
      if (options.method === "POST") {
        const body = JSON.parse(
          String(options.body),
        ) as (typeof writes)[number]["body"];
        writes.push({
          url: input,
          revision: new Headers(options.headers).get("If-Match"),
          body,
        });
        const error = nextError;
        nextError = undefined;
        if (error === "stale") {
          threads
            .get(pinA.id)!
            .messages.push(message("concurrent", "Another editor replied"));
          revision++;
          return json(
            { code: "revision_conflict", detail: "Stale revision" },
            409,
          );
        }
        if (error === "missing") {
          return json({ code: "not_found", detail: "Not Found" }, 404);
        }
        const previous = submission.get(body.client_message_id);
        if (previous) {
          return threads.has(previous.pin.id)
            ? json(previous, 201)
            : json({ code: "not_found", detail: "Comment pin not found" }, 404);
        }
        const saved = message(`msg-${writes.length}`, body.text);
        const pinId = input.match(/\/comment-pins\/([^/]+)\/thread$/)?.[1];
        const pin = pinId
          ? threads.get(pinId)!.pin
          : {
              id: submission.size ? `new-pin-${writes.length}` : "new-pin",
              position: body.position as CommentPin["position"],
              text: body.text,
            };
        const thread = threads.get(pin.id) ?? {
          pin,
          messages: [],
        };
        thread.messages.push(saved);
        threads.set(pin.id, thread);
        revision++;
        const result = { pin, message: saved };
        submission.set(body.client_message_id, result);
        if (error === "network") throw new TypeError("Network disconnected");
        if (error === "server") return json({ detail: "Bad gateway" }, 502);
        return json(result, 201);
      }
      throw Error(`Unexpected request: ${options.method} ${input}`);
    }),
  );
  rememberProjectRevision(projectId, revision);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  testClients.push(client);
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const view = () => (
    <ResourceScopeProvider projectId={projectId}>
      <EditorStoreProvider store={store}>
        <EditorActionsProvider actions={actions}>
          <QueryClientProvider client={client}>
            <ViewportProvider>
              <Scene />
            </ViewportProvider>
          </QueryClientProvider>
        </EditorActionsProvider>
      </EditorStoreProvider>
    </ResourceScopeProvider>
  );
  const mounted = render(view());
  return {
    client,
    reads,
    store,
    threads,
    writes,
    open(id: string) {
      act(() => actions.selectDesktopComment({ kind: "comment", id }));
    },
    create() {
      act(() => {
        actions.setActiveTool("comment");
        actions.selectDesktopComment({
          kind: "surface",
          hit: { position: [3, 4, 5], normal: [0, 1, 0] },
        });
      });
    },
    readOnly() {
      identity.canEdit = false;
      mounted.rerender(view());
    },
    fail(error: NonNullable<typeof nextError>) {
      nextError = error;
    },
    deletePin(id: string) {
      expect(threads.delete(id)).toBe(true);
      act(() => TestEventSource.current.revision(++revision));
    },
    replyFromAnotherEditor(id: string, text: string) {
      const thread = threads.get(id)!;
      thread.messages.push(message(`external-${revision}`, text));
      act(() => TestEventSource.current.revision(++revision));
    },
  };
}

const field = () =>
  screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Comment message" });
const send = () =>
  screen.getByRole<HTMLButtonElement>("button", { name: "Send comment" });
function type(text: string) {
  fireEvent.change(field(), { target: { value: text } });
}

afterEach(() => {
  cleanup();
  for (const client of testClients.splice(0)) client.clear();
  forgetProjectRevision(projectId);
  identity.canEdit = true;
  vi.unstubAllGlobals();
});

it("creates a pin with a public first message and ignores an immediate second submit", async () => {
  const test = setup();
  test.client.setQueryData(projectKeys.detail(projectId), {
    status: 200,
    data: { id: projectId },
  });
  test.create();
  expect(test.writes).toEqual([]);
  expect(screen.getByText(/first message is public/i)).toBeTruthy();
  expect(screen.queryByRole("combobox")).toBeNull();
  type("  New scene note  ");
  const form = send().form!;
  act(() => {
    fireEvent.submit(form);
    fireEvent.submit(form);
  });
  expect(await screen.findByText("New scene note")).toBeTruthy();
  expect(test.store.getState().desktopCommentSelection).toEqual({
    kind: "comment",
    id: "new-pin",
  });
  expect(test.writes).toEqual([
    {
      url: `${pinsUrl}/thread`,
      revision: '"4"',
      body: {
        position: [3, 4, 5],
        text: "New scene note",
        client_message_id: expect.stringMatching(/^[a-f0-9-]{36}$/),
      },
    },
  ]);
  expect(test.threads.get("new-pin")?.pin.text).toBe("New scene note");
  expect(screen.queryByText(/first message is public/i)).toBeNull();
  expect(
    test.client.getQueryState(projectKeys.detail(projectId))?.isInvalidated,
  ).toBe(true);
  expect(test.reads).toContain(`${pinsUrl}/new-pin/thread`);
});

it("appends an ordinary reply and follows another editor's reply without refreshing a closed thread", async () => {
  const test = setup();
  test.open(pinB.id);
  await screen.findByText("Editor reply B");
  test.open(pinA.id);
  await screen.findByText("Editor reply A");
  type("Please check the light");
  fireEvent.click(send());
  await screen.findByText("Please check the light");
  expect(test.writes).toEqual([
    {
      url: `${pinsUrl}/pin-a/thread`,
      revision: '"4"',
      body: {
        text: "Please check the light",
        client_message_id: expect.any(String),
      },
    },
  ]);
  await waitFor(() => expect(field().value).toBe(""));
  type("Unsent follow-up");
  test.replyFromAnotherEditor(pinA.id, "Adjusted the light");
  await screen.findByText("Adjusted the light");
  expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual(
    [
      pinA.text,
      "Editor reply A",
      "Please check the light",
      "Adjusted the light",
    ],
  );
  expect(field().value).toBe("Unsent follow-up");
  expect(test.reads.filter((url) => url === `${pinsUrl}/pin-b/thread`)).toEqual(
    [`${pinsUrl}/pin-b/thread`],
  );
});

it("keeps the unsent draft and retries an ambiguously committed save with the same client message ID", async () => {
  const test = setup();
  test.create();
  type("Retryable note");
  test.fail("network");
  fireEvent.click(send());
  await screen.findByRole("alert");
  expect(field().value).toBe("Retryable note");
  expect(send().disabled).toBe(false);
  fireEvent.click(send());
  await screen.findByText("Retryable note");
  expect(test.writes).toHaveLength(2);
  expect(test.writes[1].body).toEqual(test.writes[0].body);
  expect(test.threads.get("new-pin")?.messages).toHaveLength(1);
});

it("replays a committed reply to its original pin after switching pins", async () => {
  const test = setup();
  test.open(pinA.id);
  await screen.findByText("Editor reply A");
  type("Reply with a lost response");
  test.fail("network");
  fireEvent.click(send());
  await screen.findByRole("alert");

  test.open(pinB.id);
  await screen.findByText("Editor reply B");
  expect(screen.queryByText("Reply with a lost response")).toBeNull();
  type("Draft on B");
  fireEvent.click(
    screen.getByRole("button", { name: "Retry original comment" }),
  );
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());

  expect(field().value).toBe("Draft on B");
  expect(test.writes).toHaveLength(2);
  expect(test.writes.map(({ url }) => url)).toEqual(
    Array(2).fill(`${pinsUrl}/pin-a/thread`),
  );
  expect(test.writes[1].body).toEqual(test.writes[0].body);
  expect(test.threads.get(pinB.id)?.messages).toHaveLength(2);
  test.open(pinA.id);
  await screen.findByText("Reply with a lost response");
  expect(screen.getAllByText("Reply with a lost response")).toHaveLength(1);
});

it("blocks a different submission until an ambiguous server failure is reconciled", async () => {
  const test = setup();
  test.create();
  type("Original note");
  test.fail("server");
  fireEvent.click(send());
  await screen.findByRole("alert");

  type("Different note");
  expect(send().disabled).toBe(true);
  fireEvent.submit(send().form!);
  expect(test.writes).toHaveLength(1);

  fireEvent.click(
    screen.getByRole("button", { name: "Retry original comment" }),
  );
  await screen.findByText("Original note");
  expect(test.writes).toHaveLength(2);
  expect(test.writes[1].body).toEqual(test.writes[0].body);
});

it("keeps a pending first submission recoverable across pin switches and closing the panel", async () => {
  const test = setup();
  test.create();
  type("Original note");
  test.fail("network");
  fireEvent.click(send());
  test.open(pinB.id);
  await screen.findByText("Editor reply B");
  type("New pin B reply");
  expect(send().disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Close comment" }));
  expect(
    screen.getByRole("button", { name: "Retry original comment" }),
  ).toBeTruthy();
  test.create();
  type("Different pin draft");
  expect(send().disabled).toBe(true);
  fireEvent.click(
    screen.getByRole("button", { name: "Retry original comment" }),
  );
  await waitFor(() => expect(send().disabled).toBe(false));
  expect(field().value).toBe("Different pin draft");
  expect(test.writes).toHaveLength(2);
  expect(test.writes[1].body).toEqual(test.writes[0].body);
  expect(test.threads.get("new-pin")?.messages).toHaveLength(1);
});

it.each(["stale", "missing"] as const)(
  "keeps the original attempt when a replay gets a %s response without the deleted-pin detail",
  async (error) => {
    const test = setup();
    test.create();
    type("Note with a concurrent edit");
    test.fail("network");
    fireEvent.click(send());
    await screen.findByRole("alert");
    test.fail(error);
    fireEvent.click(send());
    await screen.findByRole("alert");
    type("Changed after uncertain replay");
    expect(send().disabled).toBe(true);
    fireEvent.click(
      screen.getByRole("button", { name: "Retry original comment" }),
    );
    await screen.findByText("Note with a concurrent edit");
    expect(test.writes.map(({ body }) => body)).toEqual(
      Array(3).fill(test.writes[0].body),
    );
    expect(test.threads.get("new-pin")?.messages).toHaveLength(1);
  },
);

it.each(["composer", "closed-panel recovery"])(
  "unblocks a new comment after a lost response and deleted pin from %s",
  async (from) => {
    const test = setup();
    test.create();
    type("Original note");
    test.fail("network");
    fireEvent.click(send());
    await screen.findByText(/could not confirm the save/i);
    expect(test.threads.get("new-pin")?.messages).toHaveLength(1);
    test.deletePin("new-pin");

    if (from === "closed-panel recovery") {
      fireEvent.click(screen.getByRole("button", { name: "Close comment" }));
      fireEvent.click(
        screen.getByRole("button", { name: "Retry original comment" }),
      );
    } else {
      fireEvent.click(send());
    }
    const notice = await screen.findByText(
      /original comment pin no longer exists/i,
    );
    expect(notice.getAttribute("role")).toBe("alert");
    expect(screen.queryByText(/was not saved/i)).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Retry original comment" }),
    ).toBeNull();
    expect(test.writes).toHaveLength(2);
    expect(test.writes[1].url).toBe(test.writes[0].url);
    expect(test.writes[1].body).toEqual(test.writes[0].body);
    expect([...test.threads.keys()]).toEqual([pinA.id, pinB.id]);

    if (from === "closed-panel recovery") test.create();
    expect(field().value).toBe("");
    type("New comment after deletion");
    expect(send().disabled).toBe(false);
    fireEvent.click(send());
    await screen.findByText("New comment after deletion");
    expect(test.writes).toHaveLength(3);
    expect(test.writes[2].body.client_message_id).not.toBe(
      test.writes[0].body.client_message_id,
    );
    expect(test.threads.get("new-pin-3")?.messages).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
  },
);

it("does not lock a draft when the client could not send without a project revision", async () => {
  const test = setup();
  forgetProjectRevision(projectId);
  test.create();
  type("Draft before loading a revision");
  fireEvent.click(send());
  await screen.findByRole("alert");
  expect(test.writes).toEqual([]);

  rememberProjectRevision(projectId, 4);
  type("Edited draft with a revision");
  expect(send().disabled).toBe(false);
  fireEvent.click(send());
  await screen.findByText("Edited draft with a revision");
  expect(test.writes).toHaveLength(1);
});

it("refreshes a stale thread without resubmitting; an edited draft uses a new ID", async () => {
  const test = setup();
  test.open(pinA.id);
  await screen.findByText("Editor reply A");
  type("First draft");
  test.fail("stale");
  fireEvent.click(send());
  await screen.findByRole("alert");
  expect(screen.getByText("Another editor replied")).toBeTruthy();
  expect(field().value).toBe("First draft");
  expect(test.writes).toHaveLength(1);
  type("Edited draft");
  fireEvent.click(send());
  await screen.findByText("Edited draft");
  expect(test.writes[1].revision).toBe('"5"');
  expect(test.writes[1].body.client_message_id).not.toBe(
    test.writes[0].body.client_message_id,
  );
});

it("switches independent histories and drafts and never displays cached editor replies to a viewer", async () => {
  const test = setup();
  test.open(pinA.id);
  await screen.findByText("Editor reply A");
  type("Draft A");
  test.open(pinB.id);
  expect(screen.queryByText("Editor reply A")).toBeNull();
  await screen.findByText("Editor reply B");
  expect(field().value).toBe("");
  test.readOnly();
  expect(screen.queryByText("Editor reply B")).toBeNull();
  expect(screen.getByText("Note B")).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  const priorReads = test.reads.filter((url) => url.endsWith("/thread"));
  test.open(pinA.id);
  await screen.findByText("Note A");
  expect(test.reads.filter((url) => url.endsWith("/thread"))).toEqual(
    priorReads,
  );
  expect(screen.queryByText("Editor reply A")).toBeNull();
});

it("never fetches a transcript when opening a pin as a viewer", async () => {
  identity.canEdit = false;
  const test = setup();
  test.open(pinA.id);
  await screen.findByText("Note A");
  expect(test.reads).toEqual([pinsUrl]);
  expect(screen.queryByRole("textbox")).toBeNull();
});
