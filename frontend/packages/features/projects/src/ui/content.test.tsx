// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ContextMenuProvider } from "@camera-path/ui-kit/context-menu-provider";
import {
  forgetProjectRevision,
  getProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectsContent } from "./content";

const session = vi.hoisted(() => ({
  owner: { kind: "editor", userId: "catalog-editor", sessionId: "session-a" },
  push: vi.fn(),
}));
const originalOwner = session.owner;
vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({
    canEdit: true,
    editorSettingsAuth: {
      read: () => session.owner,
      subscribe: () => () => {},
    },
  }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: session.push }),
}));

const source = {
  id: "source",
  name: "Saved scene",
  revision: 3,
  anchor_count: 0,
  segment_count: 0,
};
const copy = { ...source, id: "copy", name: "Saved scene (copy)", revision: 0 };

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  for (const copyId of [copy.id, "copy-1", "other-copy"])
    forgetProjectRevision(copyId);
  vi.unstubAllGlobals();
  session.owner = originalOwner;
  session.push.mockClear();
});

function dashboard() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <ContextMenuProvider>
        <ProjectsContent />
      </ContextMenuProvider>
    </QueryClientProvider>,
  );
  return { ...view, client };
}

async function duplicateFromMenu() {
  fireEvent.contextMenu(await screen.findByRole("link", { name: source.name }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate project" }));
}

it("opens the copy and recovers a lost reply using the same body and ETag after remount", async () => {
  let latestRevision = source.revision;
  const attempts: { etag: string | null; body: { request_id: string } }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/v1/projects") && init?.method === "GET") {
        return Response.json([{ ...source, revision: latestRevision }]);
      }
      if (
        url.endsWith("/api/v1/projects/source/duplicate") &&
        init?.method === "POST"
      ) {
        attempts.push({
          etag: new Headers(init.headers).get("If-Match"),
          body: JSON.parse(String(init.body)),
        });
        if (attempts.length === 1) {
          latestRevision += 1;
          throw new TypeError("network disconnected");
        }
        return Response.json(copy, { status: 201, headers: { ETag: '"0"' } });
      }
      throw new Error(`Unexpected request: ${url}`);
    }),
  );

  const first = dashboard();
  await duplicateFromMenu();
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Could not confirm the project copy",
  );
  expect(session.push).not.toHaveBeenCalled();
  first.unmount();
  dashboard();
  await duplicateFromMenu();
  await waitFor(() =>
    expect(session.push).toHaveBeenCalledExactlyOnceWith("/projects/copy"),
  );
  expect(attempts).toEqual([attempts[0], attempts[0]]);
  expect(attempts[0]).toEqual({
    etag: '"3"',
    body: { request_id: expect.any(String) },
  });
  expect(sessionStorage.length).toBe(0);
});

it.each(["late 201", "rollback 404"] as const)(
  "retains the original attempt across unmount and %s until the active owner opens the copy",
  async (gap) => {
    const firstReply = Promise.withResolvers<Response>();
    const requests: {
      revision: string | null;
      id: string;
      session: string | null;
    }[] = [];
    const receipts = new Map<string, typeof copy>();
    let revision = source.revision;
    const key = `camera-path:duplicate:${originalOwner.userId}:${source.id}`;
    let storedAtNavigation: string | null = null;
    session.push.mockImplementationOnce(() => {
      storedAtNavigation = sessionStorage.getItem(key);
    });
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/v1/projects") && init?.method === "GET")
        return Response.json([{ ...source, revision }]);
      if (
        init?.method !== "POST" ||
        !url.endsWith("/api/v1/projects/source/duplicate")
      )
        throw new Error(`Unexpected request: ${url}`);
      const { request_id: id } = JSON.parse(String(init.body));
      const headers = new Headers(init.headers);
      requests.push({
        revision: headers.get("If-Match"),
        id,
        session: headers.get("X-Camera-Path-Duplicate-Session"),
      });
      if (gap === "rollback 404" && requests.length === 2)
        return Response.json(
          { detail: "Not Found", code: "not_found" },
          { status: 404 },
        );
      const receipt = receipts.get(id) ?? {
        ...copy,
        id: `copy-${receipts.size + 1}`,
      };
      receipts.set(id, receipt);
      const success = Response.json(receipt, { status: 201 });
      if (requests.length > 1) return success;
      if (gap === "late 201") return firstReply.promise;
      throw new TypeError("Committed response lost");
    });

    const retired = dashboard();
    await duplicateFromMenu();
    await waitFor(() => expect(receipts.size).toBe(1));
    const originalAttempt = sessionStorage.getItem(key);
    expect(originalAttempt).not.toBeNull();
    retired.unmount();
    const terminalState = gap === "late 201" ? "success" : "error";
    firstReply.resolve(
      Response.json(receipts.values().next().value, { status: 201 }),
    );
    await waitFor(() =>
      expect(retired.client.getMutationCache().getAll()[0].state.status).toBe(
        terminalState,
      ),
    );
    expect(session.push).not.toHaveBeenCalled();
    expect(getProjectRevision("copy-1")).toBeUndefined();
    expect(sessionStorage.getItem(key)).toBe(originalAttempt);

    // Same actor, new server session, newer source revision.
    session.owner = { ...originalOwner, sessionId: "session-b" };
    revision++;
    const active = dashboard();
    await duplicateFromMenu();
    if (gap === "rollback 404") {
      await screen.findByRole("alert");
      expect(session.push).not.toHaveBeenCalled();
      expect(sessionStorage.getItem(key)).toBe(originalAttempt);
      active.unmount();
      dashboard();
      await duplicateFromMenu();
    }
    await waitFor(() =>
      expect(session.push).toHaveBeenCalledExactlyOnceWith("/projects/copy-1"),
    );
    expect(storedAtNavigation).toBe(originalAttempt);
    expect(getProjectRevision("copy-1")).toBe(copy.revision);
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(receipts.size).toBe(1);
    const expected = {
      id: requests[0].id,
      revision: '"3"',
      session: "session-b",
    };
    expect(requests).toEqual([
      { ...expected, session: "session-a" },
      expected,
      ...(gap === "rollback 404" ? [expected] : []),
    ]);
  },
);

it("keeps recovery attempts separate across accounts using the same source", async () => {
  const attempts: { id: string; session: string | null }[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/v1/projects") && init?.method === "GET")
      return Response.json([source]);
    if (
      !url.endsWith("/api/v1/projects/source/duplicate") ||
      init?.method !== "POST"
    )
      throw new Error(`Unexpected request: ${url}`);
    const { request_id: id } = JSON.parse(String(init.body));
    attempts.push({
      id,
      session: new Headers(init.headers).get("X-Camera-Path-Duplicate-Session"),
    });
    if (attempts.length === 1) throw new TypeError("Committed response lost");
    return Response.json(
      { ...copy, id: attempts.length === 2 ? "other-copy" : "copy" },
      { status: 201 },
    );
  });

  const first = dashboard();
  await duplicateFromMenu();
  await screen.findByRole("alert");
  first.unmount();
  const key = `camera-path:duplicate:${originalOwner.userId}:${source.id}`;
  const originalAttempt = sessionStorage.getItem(key);
  expect(originalAttempt).not.toBeNull();

  session.owner = {
    ...originalOwner,
    userId: "another-editor",
    sessionId: "another-session",
  };
  const other = dashboard();
  await duplicateFromMenu();
  await waitFor(() =>
    expect(session.push).toHaveBeenLastCalledWith("/projects/other-copy"),
  );
  expect(sessionStorage.getItem(key)).toBe(originalAttempt);
  other.unmount();

  session.owner = { ...originalOwner, sessionId: "session-c" };
  dashboard();
  await duplicateFromMenu();
  await waitFor(() =>
    expect(session.push).toHaveBeenLastCalledWith("/projects/copy"),
  );
  expect(attempts[1].id).not.toBe(attempts[0].id);
  expect(attempts).toEqual([
    { id: attempts[0].id, session: "session-a" },
    { id: attempts[1].id, session: "another-session" },
    { id: attempts[0].id, session: "session-c" },
  ]);
  expect(sessionStorage.length).toBe(0);
});
