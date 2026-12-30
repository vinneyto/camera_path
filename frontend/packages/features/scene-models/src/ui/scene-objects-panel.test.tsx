// @vitest-environment happy-dom
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { getProject } from "@camera-path/api/client/generated/client";
import {
  forgetProjectRevision,
  getProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import {
  createEditorStore,
  EditorStoreProvider,
  ResourceScopeProvider,
} from "@camera-path/store";
import type { SceneObject } from "@camera-path/types/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { ContextMenuProvider } from "@camera-path/ui-kit/context-menu-provider";
import { afterEach, expect, it, vi } from "vitest";
import { SceneObjectsPanel } from "./scene-objects-panel";
import { SceneObjectsToolbar } from "./scene-objects-toolbar";

const projectId = "panel-scene-groups";
const projectPath = `/api/v1/projects/${projectId}`;
const listPath = `${projectPath}/scene-objects`;
const root: SceneObject = {
  id: "root",
  name: "Root cube",
  group: false,
  project_id: projectId,
  position: [0, 0, 0],
  quaternion: [0, 0, 0, 1],
  scale: [1, 1, 1],
  parent_id: null,
  visible: true,
  sort_order: 0,
  format: null,
  download_url: null,
  library_asset_id: null,
  library_asset_file_id: null,
  primitive: '{"type":"cube"}',
};
const outer: SceneObject = {
  ...root,
  id: "outer",
  name: "Outer group",
  group: true,
  primitive: null,
  sort_order: 1,
};
const member: SceneObject = {
  ...root,
  id: "part",
  name: "Member cube",
  parent_id: outer.id,
  sort_order: 2,
};
const sibling: SceneObject = {
  ...member,
  id: "sibling",
  name: "Sibling cube",
  sort_order: 3,
};
const unseen: SceneObject = {
  ...member,
  id: "unseen",
  name: "Unseen child",
  visible: false,
  sort_order: 4,
};

afterEach(() => {
  cleanup();
  forgetProjectRevision(projectId);
  vi.unstubAllGlobals();
});

async function mount({ desktop = false, guest = false } = {}) {
  let revision = 7;
  const inner = {
    ...outer,
    id: "inner",
    name: "Inner group",
    parent_id: outer.id,
  };
  let rows = desktop
    ? [root, outer, inner, { ...member, parent_id: inner.id }, sibling]
    : [root, outer, member, sibling];
  let held: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const attempts: {
    path: string;
    tag: string | null;
    body: unknown;
    status: number;
  }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname;
      if (path === "/api/v1/auth/session")
        return guest
          ? new Response(null, { status: 401 })
          : Response.json({
              user_id: "editor",
              username: "editor",
              session_id: "panel-editor",
            });
      if (init.method === "GET") {
        if (path === "/api/v1/library") return Response.json([]);
        if (path === projectPath)
          return Response.json(
            { id: projectId },
            { headers: { ETag: `"${revision}"` } },
          );
        expect(path).toBe(listPath);
        await held?.promise;
        return Response.json(rows, { headers: { ETag: `"${revision}"` } });
      }
      if (init.method === "DELETE") {
        const tag = new Headers(init.headers).get("If-Match");
        expect(tag).toBe(`"${revision}"`);
        expect(path).toBe(`${listPath}/${member.id}`);
        attempts.push({ path, tag, body: null, status: 204 });
        rows = rows.filter((item) => item.id !== member.id);
        revision++;
        return new Response(null, {
          status: 204,
          headers: { ETag: `"${revision}"` },
        });
      }
      expect(init.method).toBe("POST");
      const isGroup = path === `${listPath}/group`;
      expect(path).toBe(
        isGroup ? `${listPath}/group` : `${listPath}/outer/ungroup`,
      );
      const tag = new Headers(init.headers).get("If-Match");
      const body = init.body ? JSON.parse(String(init.body)) : null;
      const status = tag !== `"${revision}"` ? 409 : isGroup ? 201 : 204;
      attempts.push({ path, tag, body, status });
      if (status === 409)
        return Response.json({ detail: "Scene list changed" }, { status });
      revision++;
      const headers = { ETag: `"${revision}"` };
      if (isGroup) {
        const created = {
          ...outer,
          id: "new",
          name: "New group",
          sort_order: rows.length,
        };
        rows = [
          ...rows.map((row) =>
            body.object_ids.includes(row.id)
              ? { ...row, parent_id: created.id }
              : row,
          ),
          created,
        ];
        return Response.json(created, { status, headers });
      }
      rows = rows
        .filter((row) => row.id !== outer.id)
        .map((row) =>
          row.parent_id === outer.id ? { ...row, parent_id: null } : row,
        );
      return new Response(null, { status, headers });
    }),
  );
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <ResourceScopeProvider projectId={projectId}>
        <EditorStoreProvider store={store}>
          <EditorActionsProvider actions={actions}>
            <AuthProvider>
              <ContextMenuProvider>
                {desktop ? <SceneObjectsToolbar /> : <SceneObjectsPanel />}
              </ContextMenuProvider>
            </AuthProvider>
          </EditorActionsProvider>
        </EditorStoreProvider>
      </ResourceScopeProvider>
    </QueryClientProvider>,
  );
  const details = screen.getByLabelText("Scene objects", {
    selector: "summary",
  }).parentElement as HTMLDetailsElement;
  details.open = true;
  if (desktop) await screen.findByRole("button", { name: "Member cube" });
  else await screen.findByRole("button", { name: "Add light" });
  return {
    attempts,
    actions,
    details,
    selection() {
      const { groupPath, selectedTarget, additionalObjectIds } =
        store.getState().sceneInteraction;
      return {
        path: groupPath,
        primary: selectedTarget?.id ?? null,
        additional: additionalObjectIds,
      };
    },
    async advanceProjectOnly() {
      held = Promise.withResolvers<void>();
      rows = [...rows, unseen];
      revision++;
      await getProject(projectId);
      expect(getProjectRevision(projectId)).toBe(8);
    },
    read: () => ({ revision, rows: structuredClone(rows) }),
    releaseList() {
      held?.resolve();
    },
  };
}

const button = (name: string) => screen.getByRole("button", { name });

it("keeps matching ancestors and selects the exact nested object from the desktop hierarchy", async () => {
  const test = await mount({ desktop: true });
  const card = within(
    screen.getByRole("complementary", { name: "Scene objects" }),
  );
  const search = card.getByRole("searchbox", { name: "Search scene objects" });
  expect(card.queryByRole("button", { name: "Add light" })).toBeNull();
  act(() => test.actions.selectObject({ id: root.id }));
  expect(button(root.name).getAttribute("aria-pressed")).toBe("true");
  fireEvent.change(search, { target: { value: " MEMBER " } });
  expect(button(outer.name)).toBeTruthy();
  expect(button("Inner group")).toBeTruthy();
  expect(card.queryByRole("button", { name: sibling.name })).toBeNull();
  expect(test.selection().primary).toBe(root.id);
  expect(fireEvent.keyDown(search, { key: "Escape" })).toBe(false);
  expect(button(sibling.name)).toBeTruthy();
  expect(test.selection().primary).toBe(root.id);
  fireEvent.click(button(member.name));
  expect(test.selection()).toEqual({
    path: [outer.id, "inner"],
    primary: member.id,
    additional: [],
  });
  expect(button(member.name).getAttribute("aria-pressed")).toBe("true");
  fireEvent.change(search, { target: { value: "" } });
  expect(button(sibling.name)).toBeTruthy();
  fireEvent.click(card.getByRole("button", { name: "Close scene objects" }));
  expect(test.details.open).toBe(false);
  expect(test.selection().primary).toBe(member.id);
});

it("offers only Delete and protects parents even when search hides their children", async () => {
  const test = await mount({ desktop: true });
  await screen.findByLabelText("Scene object settings", {
    selector: "summary",
  });
  const search = screen.getByRole("searchbox", {
    name: "Search scene objects",
  });
  fireEvent.change(search, { target: { value: outer.name } });
  fireEvent.contextMenu(button(outer.name));
  const deleteItem = () => screen.getByRole("menuitem", { name: "Delete" });
  expect(screen.getAllByRole("menuitem")).toEqual([deleteItem()]);
  expect(deleteItem().getAttribute("aria-disabled")).toBe("true");
  fireEvent.change(search, { target: { value: "" } });
  fireEvent.click(button(member.name));
  fireEvent.contextMenu(button(member.name));
  expect(deleteItem().getAttribute("aria-disabled")).toBeNull();
  fireEvent.click(deleteItem());
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: member.name })).toBeNull(),
  );
  expect(test.attempts).toEqual([
    { path: `${listPath}/${member.id}`, tag: '"7"', body: null, status: 204 },
  ]);
  expect(test.selection().primary).toBeNull();
});

it("keeps modifier-click selection in the active desktop group scope", async () => {
  const test = await mount({ desktop: true });
  fireEvent.click(button(root.name));
  fireEvent.click(button(member.name), { ctrlKey: true });
  expect(test.selection()).toEqual({
    path: [],
    primary: root.id,
    additional: [outer.id],
  });

  fireEvent.click(button(member.name));
  fireEvent.click(button(sibling.name), { shiftKey: true });
  expect(test.selection()).toEqual({
    path: [outer.id, "inner"],
    primary: member.id,
    additional: [],
  });
});

it("does not offer a delete menu to guests", async () => {
  const test = await mount({ desktop: true, guest: true });
  fireEvent.click(button(member.name));
  expect(test.selection().primary).toBe(member.id);
  fireEvent.contextMenu(button(member.name));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(test.attempts).toEqual([]);
});

it("selects only the visible scope owner until explicitly entering a group", async () => {
  const test = await mount();
  fireEvent.click(button("Member cube"));
  expect(test.selection()).toEqual({
    path: [],
    primary: "outer",
    additional: [],
  });
  fireEvent.click(button("Sibling cube"), { ctrlKey: true });
  expect(test.selection()).toEqual({ path: [], primary: null, additional: [] });
  fireEvent.click(button("Member cube"), { metaKey: true });
  expect(test.selection()).toEqual({
    path: [],
    primary: "outer",
    additional: [],
  });
  fireEvent.click(button("Root cube"), { ctrlKey: true });
  expect(test.selection()).toEqual({
    path: [],
    primary: "outer",
    additional: ["root"],
  });
  fireEvent.click(button("Root cube"), { metaKey: true });
  fireEvent.click(button("Enter group"));
  fireEvent.click(button("Member cube"), { ctrlKey: true });
  fireEvent.click(button("Sibling cube"), { metaKey: true });
  expect(test.selection()).toEqual({
    path: ["outer"],
    primary: "part",
    additional: ["sibling"],
  });
  expect(test.attempts).toEqual([]);
});

it.each(["Group", "Ungroup"] as const)(
  "rejects stale %s until the actual list with the unseen child arrives",
  async (command) => {
    const test = await mount();
    fireEvent.click(button("Outer group"));
    if (command === "Group")
      fireEvent.click(button("Root cube"), { ctrlKey: true });
    const selection = test.selection();
    await test.advanceProjectOnly();
    const before = test.read();
    expect(screen.queryByText("Unseen child")).toBeNull();
    fireEvent.click(button(command));
    const isGroup = command === "Group";
    const path = `${listPath}/${isGroup ? "group" : "outer/ungroup"}`;
    const body = isGroup ? { object_ids: ["root", "outer"] } : null;
    try {
      await waitFor(() =>
        expect(test.attempts).toEqual([
          { path, body, tag: '"7"', status: 409 },
        ]),
      );
      expect(test.read()).toEqual(before);
      expect(test.selection()).toEqual(selection);
      expect(screen.queryByText("Unseen child")).toBeNull();
    } finally {
      test.releaseList();
    }
    await screen.findByText("Unseen child");
    await waitFor(() =>
      expect((button(command) as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(button(command));
    await waitFor(() =>
      expect(test.attempts).toEqual([
        { path, body, tag: '"7"', status: 409 },
        { path, body, tag: '"8"', status: isGroup ? 201 : 204 },
      ]),
    );
    expect(test.read().revision).toBe(9);
    expect(
      test.read().rows.find((row) => row.id === unseen.id)?.parent_id,
    ).toBe(isGroup ? outer.id : null);
  },
);

it("does not dispatch a queued hierarchy action after the exact selection leaves and returns", async () => {
  const test = await mount();
  fireEvent.click(button("Outer group"));
  act(() => {
    button("Ungroup").click();
    test.actions.selectObject({ id: "root" });
    test.actions.selectObject({ id: "outer" });
  });
  await screen.findByRole("alert");
  expect(test.attempts).toEqual([]);
  expect(test.read().revision).toBe(7);
});
