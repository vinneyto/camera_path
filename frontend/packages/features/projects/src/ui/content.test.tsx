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
import { forgetProjectRevision } from "@camera-path/api/client/orval-fetch";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectsContent } from "./content";

const session = vi.hoisted(() => ({
  owner: { kind: "editor", userId: "catalog-editor", sessionId: "session" },
  push: vi.fn(),
}));
vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({
    canEdit: true,
    editorSettingsAuth: { read: () => session.owner },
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
  forgetProjectRevision(copy.id);
  vi.unstubAllGlobals();
  session.push.mockClear();
});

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

  function dashboard() {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return render(
      <QueryClientProvider client={client}>
        <ContextMenuProvider>
          <ProjectsContent />
        </ContextMenuProvider>
      </QueryClientProvider>,
    );
  }
  async function duplicateFromMenu() {
    fireEvent.contextMenu(
      await screen.findByRole("link", { name: source.name }),
    );
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Duplicate project" }),
    );
  }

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
