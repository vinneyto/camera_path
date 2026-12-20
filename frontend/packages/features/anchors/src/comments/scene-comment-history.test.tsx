// @vitest-environment happy-dom
import {
  EditorActionsProvider,
  createEditorActions,
} from "@camera-path/actions";
import { getListSceneObjectsQueryKey } from "@camera-path/api/client/generated/client";
import {
  forgetProjectRevision,
  rememberProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { useDisplayedSceneModels } from "@camera-path/api/resources/use-displayed-scene-models";
import {
  EditorStoreProvider,
  ResourceScopeProvider,
  createEditorStore,
} from "@camera-path/store";
import type {
  CommentSceneCommit,
  CommentThread,
  SceneObject,
} from "@camera-path/types/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { SceneCommentHistory } from "./scene-comment-history";

vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ userId: "editor", canEdit: true }),
}));

const project = "history-fixture";
const base = `/api/v1/projects/${project}`;
const scene: SceneObject[] = [
  {
    id: "cube",
    project_id: project,
    sort_order: 0,
    name: "Cube",
    position: [3, 0, 0],
    parent_id: null,
    quaternion: [0, 0, 0, 1],
    scale: [1, 1, 1],
    format: null,
    library_asset_id: null,
    library_asset_file_id: null,
    download_url: null,
    primitive: '{"type":"cube"}',
    visible: true,
  },
  {
    id: "unrelated",
    project_id: project,
    sort_order: 1,
    name: "Other thread",
    position: [9, 0, 0],
    parent_id: null,
    quaternion: [0, 0, 0, 1],
    scale: [1, 1, 1],
    format: null,
    library_asset_id: null,
    library_asset_file_id: null,
    download_url: null,
    primitive: '{"type":"cube"}',
    visible: true,
  },
];
const commits: CommentSceneCommit[] = [1, 2, 3].map((n) => ({
  id: `c${n}`,
  message_id: `m${n}`,
  published_revision: n + 4,
  forward: [],
  inverse: [
    { op: "update", object_id: "cube", changes: { position: [n - 1, 0, 0] } },
  ],
}));
const threads = ["pin", "other"].map((id): CommentThread => ({
  pin: {
    id,
    position: [0, 0, 0],
    scene_object_id: null,
    status: "done",
    text: "Original note",
  },
  messages: [id, "m1", "m2", "m3"].map((id, i) => ({
    id,
    text: i ? `Agent result ${i}` : "Original note",
    author_kind: i ? "local_agent" : null,
    author_id: null,
    attachments: [],
    created_at: null,
    edited_at: null,
    is_solution: Boolean(i),
  })),
}));

afterEach(() => {
  cleanup();
  forgetProjectRevision(project);
  vi.unstubAllGlobals();
});

function ViewportProbe() {
  const { objects, previewing } = useDisplayedSceneModels();
  const positions = objects.map((object) => object.position[0]).join(",");
  return (
    <output aria-label="Rendered snapshot" data-positions={positions}>
      {previewing ? positions : "current"}
    </output>
  );
}

function setup(mode: "success" | "stale" | "blocked" | "legacy" = "success") {
  let etag = '"7"';
  let current = commits;
  let restored = false;
  let fault:
    | "ok"
    | "failed scene"
    | "stale scene"
    | "failed thread"
    | "mixed history"
    | "wrong retained history"
    | "coherent stale" = "ok";
  let receiptFault: "missing revision" | "wrong discards" | undefined;
  const sceneGate = Promise.withResolvers<void>();
  let holdScene = false;
  function supersede() {
    etag = '"10"';
    current = commits.slice(0, 1);
  }
  const writes: Array<{
    url: string;
    tag: string | null;
    body: BodyInit | null | undefined;
  }> = [];
  const reads: string[] = [];
  const reply = (data: unknown, status = 200, tag: string | null = etag) =>
    Response.json(data, { status, headers: tag ? { ETag: tag } : {} });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input, "http://localhost").pathname;
      if (init?.method === "POST") {
        writes.push({
          url,
          tag: new Headers(init.headers).get("If-Match"),
          body: init.body,
        });
        if (mode === "blocked")
          return reply(
            {
              code: "reference_conflict",
              detail: "The cube is used by an archived comment.",
            },
            409,
          );
        if (mode === "stale" && writes.length === 1) {
          etag = '"8"';
          return reply(
            { code: "revision_conflict", detail: "Stale revision." },
            409,
          );
        }
        etag = '"9"';
        restored = true;
        current = commits.slice(0, Number(url.match(/\/c(\d)\/restore$/)?.[1]));
        const receipt = reply(
          {
            discarded_commit_ids:
              receiptFault === "wrong discards"
                ? ["unreviewed"]
                : commits
                    .slice(current.length)
                    .map(({ id }) => id)
                    .reverse(),
          },
          200,
          receiptFault === "missing revision" ? null : etag,
        );
        if (receiptFault) supersede();
        return receipt;
      }
      reads.push(url);
      const readTag = restored && fault === "coherent stale" ? '"7"' : etag;
      if (url === `${base}/scene-objects`) {
        if (!restored) return reply(scene);
        if (holdScene) await sceneGate.promise;
        if (fault === "failed scene")
          return reply({ detail: "Scene GET failed" }, 503);
        if (fault === "stale scene") return reply(scene, 200, '"7"');
        return reply(
          [
            { ...scene[0], position: [current.length, 0, 0] },
            { ...scene[1], position: [12, 0, 0] },
          ],
          200,
          readTag,
        );
      }
      if (url === `${base}/comment-pins`)
        return reply(
          threads.map((thread) => thread.pin),
          200,
          readTag,
        );
      if (url === `${base}/comment-pins/pin/thread/commits`)
        return mode === "legacy"
          ? reply({}, 404)
          : reply(
              fault === "wrong retained history" ? current.slice(1) : current,
              200,
              fault === "mixed history" ? '"9"' : readTag,
            );
      if (url === `${base}/comment-pins/other/thread/commits`) return reply([]);
      if (url === `${base}/comment-pins/pin/thread`)
        return fault === "failed thread"
          ? reply({ detail: "Thread GET failed" }, 503)
          : reply(threads[0], 200, readTag);
      throw new Error(`Unexpected request: ${url}`);
    }),
  );
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  function tree(index = 0) {
    const thread = threads[index];
    return (
      <QueryClientProvider client={client}>
        <ResourceScopeProvider projectId={project}>
          <EditorStoreProvider store={store}>
            <EditorActionsProvider actions={actions}>
              <ViewportProbe />
              <SceneCommentHistory key={thread.pin.id} thread={thread} />
            </EditorActionsProvider>
          </EditorStoreProvider>
        </ResourceScopeProvider>
      </QueryClientProvider>
    );
  }
  return {
    ...render(tree()),
    tree,
    client,
    writes,
    reads,
    store,
    actions,
    holdScene: () => {
      holdScene = true;
    },
    releaseScene: sceneGate.resolve,
    setReadFault: (value: typeof fault) => {
      fault = value;
    },
    setReceiptFault: (value: typeof receiptFault) => {
      receiptFault = value;
    },
    supersede,
  };
}

async function older() {
  const previous = await screen.findByRole("button", {
    name: "Previous scene commit",
  });
  await waitFor(() =>
    expect((previous as HTMLButtonElement).disabled).toBe(false),
  );
  fireEvent.click(previous);
}

it("shows applied scene commits next to their messages and navigates without writes or cache edits", async () => {
  const h = setup();
  await older();
  await waitFor(() =>
    expect(screen.getByLabelText("Rendered snapshot").textContent).toBe("2,9"),
  );
  const row = screen.getByText("Agent result 2").closest("li")!;
  expect(within(row).getByText("Previewed")).toBeTruthy();
  expect(within(row).getByText("Applied")).toBeTruthy();
  expect(
    within(screen.getByText("Original note").closest("li")!).queryByText(
      /commit/i,
    ),
  ).toBeNull();
  await older();
  await waitFor(() =>
    expect(screen.getByLabelText("Rendered snapshot").textContent).toBe("1,9"),
  );
  fireEvent.click(screen.getByRole("button", { name: "Next scene commit" }));
  await waitFor(() =>
    expect(screen.getByLabelText("Rendered snapshot").textContent).toBe("2,9"),
  );
  fireEvent.click(screen.getByRole("button", { name: "Return to current" }));
  expect(screen.getByLabelText("Rendered snapshot").textContent).toBe(
    "current",
  );
  await older();
  await waitFor(() =>
    expect(screen.getByLabelText("Rendered snapshot").textContent).toBe("2,9"),
  );
  h.rerender(h.tree(1));
  expect(screen.getByLabelText("Rendered snapshot").textContent).toBe(
    "current",
  );
  expect(h.writes).toEqual([]);
  expect(
    h.client.getQueryData<{ data: SceneObject[] }>(
      getListSceneObjectsQueryKey(project),
    )?.data,
  ).toEqual(scene);
});

it("confirms exactly which newer commits are discarded, uses the reviewed If-Match, and preserves messages", async () => {
  const h = setup();
  await older();
  await older();
  fireEvent.click(
    await screen.findByRole("button", { name: "Restore this commit" }),
  );
  const dialog = screen.getByRole("alertdialog");
  expect(within(dialog).getByText(/Agent result 2/)).toBeTruthy();
  expect(within(dialog).getByText(/Agent result 3/)).toBeTruthy();
  expect(h.writes).toEqual([]);
  // The generic mutation transport would substitute this newer cached revision.
  rememberProjectRevision(project, 8);
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Restore and discard" }),
  );
  await waitFor(() =>
    expect(h.writes).toEqual([
      {
        url: `${base}/comment-pins/pin/thread/commits/c1/restore`,
        tag: '"7"',
        body: undefined,
      },
    ]),
  );
  expect(await screen.findByText(/^Scene restored\./)).toBeTruthy();
  expect(screen.queryByText("Scene commit 3")).toBeNull();
  expect(screen.getByText("Agent result 3")).toBeTruthy();
  expect(screen.getByLabelText("Rendered snapshot").textContent).toBe(
    "current",
  );
  expect(
    screen.getByLabelText("Rendered snapshot").getAttribute("data-positions"),
  ).toBe("1,12");
});

it.each([
  "failed scene",
  "stale scene",
  "failed thread",
  "coherent stale",
] as const)(
  "keeps preview through restore reconciliation and only retries reads (%s GET)",
  async (failure) => {
    const h = setup();
    act(() =>
      h.actions.selectSceneTarget({ target: { kind: "comment", id: "pin" } }),
    );
    await older();
    await older();
    h.holdScene();
    h.setReadFault(failure);
    fireEvent.click(
      await screen.findByRole("button", { name: "Restore this commit" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Restore and discard" }),
    );
    try {
      await waitFor(() =>
        expect(
          h.reads.filter((url) => url.endsWith("/scene-objects")),
        ).toHaveLength(2),
      );
      expect(screen.getByLabelText("Rendered snapshot").textContent).toBe(
        "1,9",
      );
      expect(screen.queryByText(/^Scene restored\./)).toBeNull();
    } finally {
      h.releaseScene();
    }
    expect(await screen.findByText(/restored on the server/i)).toBeTruthy();
    expect(screen.queryByText(/^Scene restored\./)).toBeNull();
    expect(screen.getByLabelText("Rendered snapshot").textContent).toBe("1,9");
    act(() =>
      h.actions.selectSceneTarget({ target: { kind: "comment", id: "other" } }),
    );
    expect(h.store.getState().sceneInteraction.selectedTarget?.id).toBe("pin");
    const readsBeforeRetry = h.reads.length;
    h.setReadFault("ok");
    fireEvent.click(screen.getByRole("button", { name: "Retry refresh" }));
    expect(await screen.findByText(/^Scene restored\./)).toBeTruthy();
    expect(h.writes).toHaveLength(1);
    expect(h.reads.slice(readsBeforeRetry)).toEqual(
      expect.arrayContaining([
        `${base}/scene-objects`,
        `${base}/comment-pins/pin/thread`,
        `${base}/comment-pins/pin/thread/commits`,
      ]),
    );
    expect(screen.getByLabelText("Rendered snapshot").textContent).toBe(
      "current",
    );
    expect(
      screen.getByLabelText("Rendered snapshot").getAttribute("data-positions"),
    ).toBe("1,12");
    expect(
      h.client
        .getQueryData<{ data: SceneObject[] }>(
          getListSceneObjectsQueryKey(project),
        )
        ?.data.map((object) => object.position[0]),
    ).toEqual([1, 12]);
    expect(screen.getByText("Agent result 3")).toBeTruthy();
  },
);

it("accepts a coherent later restore with the selected commit gone, after GET-only retry", async () => {
  const h = setup();
  await older();
  const snapshot = screen.getByLabelText("Rendered snapshot");
  expect(snapshot.textContent).toBe("2,9");
  h.setReadFault("failed scene");
  fireEvent.click(
    await screen.findByRole("button", { name: "Restore this commit" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Restore and discard" }));
  const retry = await screen.findByRole("button", { name: "Retry refresh" });
  h.supersede();
  h.setReadFault("mixed history");
  fireEvent.click(retry);
  await screen.findByRole("button", { name: "Retry refresh" });
  expect(snapshot.textContent).toBe("2,9");
  expect(screen.queryByText(/showing a newer/i)).toBeNull();

  h.setReadFault("ok");
  const readsBeforeRetry = h.reads.length;
  fireEvent.click(screen.getByRole("button", { name: "Retry refresh" }));
  expect(await screen.findByText(/a later restore superseded/i)).toBeTruthy();
  expect(screen.queryByText(/^Scene restored\./)).toBeNull();
  expect(snapshot.textContent).toBe("current");
  expect(snapshot.getAttribute("data-positions")).toBe("1,12");
  expect(screen.getByText("Agent result 2")).toBeTruthy();
  expect(screen.queryByText("Scene commit 2")).toBeNull();
  expect(h.reads.slice(readsBeforeRetry)).toEqual(
    expect.arrayContaining([
      `${base}/scene-objects`,
      `${base}/comment-pins/pin/thread`,
      `${base}/comment-pins/pin/thread/commits`,
      `${base}/comment-pins`,
    ]),
  );
  expect(h.writes.map(({ url }) => url)).toEqual([
    `${base}/comment-pins/pin/thread/commits/c2/restore`,
  ]);
});

it.each(["missing revision", "wrong discards"] as const)(
  "cannot verify a restore with an invalid receipt (%s) even if the server now has a newer snapshot",
  async (fault) => {
    const h = setup();
    await older();
    h.setReceiptFault(fault);
    fireEvent.click(
      await screen.findByRole("button", { name: "Restore this commit" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Restore and discard" }),
    );
    expect(
      await screen.findByText(/restore response could not be verified/i),
    ).toBeTruthy();
    expect(screen.getByLabelText("Rendered snapshot").textContent).toBe("2,9");
    expect(screen.queryByText(/^Scene restored\./)).toBeNull();
    expect(screen.queryByText(/showing a newer/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry refresh" })).toBeNull();
    expect(h.writes).toHaveLength(1);
  },
);

it("does not claim an exact restore when readback lost an earlier retained commit", async () => {
  const h = setup();
  await older();
  h.setReadFault("wrong retained history");
  fireEvent.click(
    await screen.findByRole("button", { name: "Restore this commit" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Restore and discard" }));
  expect(
    await screen.findByRole("button", { name: "Retry refresh" }),
  ).toBeTruthy();
  expect(screen.getByLabelText("Rendered snapshot").textContent).toBe("2,9");
  expect(screen.queryByText(/^Scene restored\./)).toBeNull();
  expect(h.writes).toHaveLength(1);
});

it("refreshes a stale restore and requires a newly reviewed preview and confirmation", async () => {
  const h = setup("stale");
  await older();
  fireEvent.click(
    await screen.findByRole("button", { name: "Restore this commit" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Restore and discard" }));
  expect(
    await screen.findByText(/review the refreshed scene history/i),
  ).toBeTruthy();
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.getByLabelText("Rendered snapshot").textContent).toBe(
    "current",
  );
  expect(h.writes).toHaveLength(1);
  await older();
  fireEvent.click(
    await screen.findByRole("button", { name: "Restore this commit" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Restore and discard" }));
  await waitFor(() =>
    expect(h.writes.map((write) => write.tag)).toEqual(['"7"', '"8"']),
  );
});

it("reports a blocked reference without rewriting current data or retrying", async () => {
  const h = setup("blocked");
  await older();
  fireEvent.click(
    await screen.findByRole("button", { name: "Restore this commit" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Restore and discard" }));
  expect(await screen.findByText(/used by an archived comment/)).toBeTruthy();
  expect(h.writes).toHaveLength(1);
  expect(
    h.client.getQueryData<{ data: SceneObject[] }>(
      getListSceneObjectsQueryKey(project),
    )?.data,
  ).toEqual(scene);
});

it("keeps ordinary history when the optional endpoint is absent", async () => {
  const h = setup("legacy");
  await waitFor(() =>
    expect(h.reads).toContain(`${base}/comment-pins/pin/thread/commits`),
  );
  expect(screen.getByText("Agent result 3")).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: "Previous scene commit" }),
  ).toBeNull();
  expect(h.writes).toEqual([]);
});

it("withdraws a reviewed snapshot and confirmation when canonical scene receives a newer ETag", async () => {
  const h = setup();
  await older();
  fireEvent.click(
    await screen.findByRole("button", { name: "Restore this commit" }),
  );
  expect(screen.getByRole("alertdialog")).toBeTruthy();
  act(() =>
    h.client.setQueryData(getListSceneObjectsQueryKey(project), {
      data: scene,
      status: 200,
      headers: new Headers({ ETag: '"8"' }),
    }),
  );
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(screen.getByLabelText("Rendered snapshot").textContent).toBe(
    "current",
  );
  expect(screen.getByText(/scene changed/i)).toBeTruthy();
  expect(
    (
      screen.getByRole("button", {
        name: "Previous scene commit",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
  expect(h.writes).toEqual([]);
});
