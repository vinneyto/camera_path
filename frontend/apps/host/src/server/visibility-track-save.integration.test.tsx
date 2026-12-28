// @vitest-environment happy-dom
import React from "react";
import { request } from "node:http";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { expect, it, vi, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { PROJECT_TIMELINE_SESSION_HEADER } from "@camera-path/api/identity/project-timeline-session";
import { forgetProjectRevision } from "@camera-path/api/client/orval-fetch";
import {
  getGetCompiledTrajectoryQueryKey,
  getListSceneObjectsQueryKey,
} from "@camera-path/api/client/generated/client";
import {
  createEditorStore,
  EditorStoreProvider,
  ResourceScopeProvider,
} from "@camera-path/store";
import type { VisibilityTrack } from "@camera-path/types/api";
import { GET, PATCH } from "@/app/api/v1/[...path]/route";
import { VisibilityTrackAuthoring } from "../../../../packages/features/playback/src/ui/visibility-track-authoring";

const origin = "https://visibility.test";
const backend = "http://127.0.0.1:8000";
const path = "/api/v1/capabilities/project-timeline";
const sessionPath = "/api/v1/auth/session";
const sessions = {
  A: {
    session_id: "00000000-0000-4000-8000-000000000001",
    user_id: "editor",
    username: "editor",
  },
  B: {
    session_id: "00000000-0000-4000-8000-000000000002",
    user_id: "editor",
    username: "editor",
  },
};
const keep: VisibilityTrack = {
  property: "visible",
  target: { kind: "placement", id: "keep" },
  enabled: false,
  keys: [{ id: "keep-key", time_seconds: 4, value: true }],
};
const retired: VisibilityTrack = {
  property: "visible",
  target: { kind: "placement", id: "reused" },
  enabled: true,
  keys: [{ id: "retired-key", time_seconds: 2, value: false }],
};
const realURL = process.env.CP_VISIBILITY_UI_BACKEND;
type Actor = keyof typeof sessions | null;

async function throughLoopback(url: URL, init: RequestInit) {
  expect(url.hostname).toBe("127.0.0.1");
  const body = init.body ? await new Response(init.body).text() : undefined;
  return new Promise<Response>((resolve, reject) => {
    const outgoing = request(
      url.href,
      {
        method: init.method,
        headers: Object.fromEntries(new Headers(init.headers)),
      },
      (reply) => {
        let text = "";
        reply.setEncoding("utf8");
        reply.on("data", (value: string) => {
          text += value;
        });
        reply.on("error", reject);
        reply.on("end", () => {
          const headers = new Headers();
          for (const [name, value] of Object.entries(reply.headers)) {
            if (typeof value === "string") headers.set(name, value);
          }
          resolve(new Response(text, { status: reply.statusCode, headers }));
        });
      },
    );
    outgoing.on("error", reject);
    outgoing.setTimeout(5000, () =>
      outgoing.destroy(new Error("Loopback request timed out")),
    );
    outgoing.end(body);
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function setup({
  actor: initial = "A",
  real = false,
  initialCapability = { version: 1, visibility_tracks: true },
}: { actor?: "A" | null; real?: boolean; initialCapability?: unknown } = {}) {
  const project = real
    ? process.env.CP_VISIBILITY_UI_PROJECT!
    : "visibility-fixture";
  const upstreamOrigin = real ? realURL! : backend;
  const tokenA = real ? process.env.CP_VISIBILITY_UI_TOKEN! : "A";
  const target = real ? process.env.CP_VISIBILITY_UI_GROUP! : "group";
  const root = `/api/v1/projects/${project}`;
  forgetProjectRevision(project);
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: 3 },
    },
  });
  const editor = createEditorStore();
  let actor: Actor = initial;
  let revision = 7;
  let active = [keep];
  let stale = [retired];
  let capability = initialCapability;
  let capabilityStatus = 200;
  let replaceAtDispatch = false;
  let rejectAtServer = false;
  let caps = 0;
  let gate:
    | {
        entered: PromiseWithResolvers<void>;
        release: PromiseWithResolvers<void>;
      }
    | undefined;
  const attempted: {
    etag: string | null;
    session: string | null;
    actor: Actor;
  }[] = [];
  const forwarded: {
    etag: string | null;
    patch: { visibility_tracks: VisibilityTrack[] };
  }[] = [];
  const compiled = () => ({
    project_id: project,
    revision,
    duration_seconds: 0,
    total_length: 0,
    position_segments: [],
    arc_length_table: [],
    motion_profile: { default_speed: 1, keyframes: [] },
    timeline: {
      duration_seconds: 10,
      visibility_tracks: active,
      stale_visibility_tracks: stale,
    },
  });
  let scene: {
    id: string;
    name: string;
    project_id: string;
    group?: boolean;
  }[] = [
    { id: target, name: "Assembly", group: true },
    {
      id: "keep",
      name: "Control",
      primitive: "box",
      library_asset_id: "asset-id",
    },
    { id: "reused", name: "Replacement placement" },
    { id: "light", name: "Light", light: { type: "ambient" } },
    { id: "sky", name: "Background", skybox: true },
    { id: "foreign", name: "Wrong project", project_id: "other" },
  ].map((object) => ({ project_id: project, ...object }));

  vi.stubEnv("CAMERA_PATH_BACKEND_URL", upstreamOrigin);
  vi.stubGlobal(
    "fetch",
    async (input: string | URL, init: RequestInit = {}) => {
      const url = new URL(input, origin);
      const headers = new Headers(init.headers);
      const method = init.method ?? "GET";
      expect(init.cache).toBe("no-store");
      if (url.origin === upstreamOrigin) {
        if (method === "PATCH") {
          expect(headers.has(PROJECT_TIMELINE_SESSION_HEADER)).toBe(false);
          const body = await new Response(init.body).text();
          forwarded.push({
            etag: headers.get("If-Match"),
            patch: JSON.parse(body),
          });
          if (real) return throughLoopback(url, { ...init, body });
          if (rejectAtServer || headers.get("If-Match") !== `"${revision}"`) {
            return Response.json(
              { detail: "Project revision conflict" },
              { status: 409 },
            );
          }
          const tracked = forwarded.at(-1)!.patch.visibility_tracks;
          active = tracked.filter(
            (track) =>
              !stale.some((item) => item.target.id === track.target.id),
          );
          stale = stale.filter((track) =>
            tracked.some((item) => item.target.id === track.target.id),
          );
          revision++;
          return Response.json(compiled(), {
            headers: { ETag: `"${revision}"` },
          });
        }
        if (real) return throughLoopback(url, init);
        if (url.pathname === sessionPath) {
          const who = headers.get("Authorization")?.slice(7);
          return who === "A" || who === "B"
            ? Response.json(sessions[who])
            : Response.json({}, { status: 401 });
        }
        if (url.pathname === path)
          return Response.json(capability, { status: capabilityStatus });
        if (
          url.pathname === `${root}/trajectory/compiled` ||
          url.pathname === `${root}/scene-objects`
        ) {
          return Response.json(
            url.pathname.endsWith("/compiled") ? compiled() : scene,
            { headers: { ETag: `"${revision}"` } },
          );
        }
        throw new Error(`Unexpected upstream request: ${url.pathname}`);
      }
      if (url.pathname === path) {
        caps++;
        const current = gate;
        if (current) {
          gate = undefined;
          current.entered.resolve();
          await current.release.promise;
        }
      }
      if (method === "PATCH") {
        if (replaceAtDispatch) actor = "B";
        attempted.push({
          etag: headers.get("If-Match"),
          session: headers.get(PROJECT_TIMELINE_SESSION_HEADER),
          actor,
        });
      }
      const next = new NextRequest(url.href, {
        method,
        headers,
        body: init.body,
      });
      next.headers.set("Origin", origin);
      if (actor)
        next.cookies.set("camera-path-session", actor === "A" ? tokenA : "B");
      const response = await (method === "PATCH" ? PATCH(next) : GET(next));
      expect(response.headers.has("Set-Cookie")).toBe(false);
      return response;
    },
  );

  const mounted = render(
    <QueryClientProvider client={client}>
      <AuthProvider>
        <ResourceScopeProvider projectId={project}>
          <EditorStoreProvider store={editor}>
            <VisibilityTrackAuthoring />
          </EditorStoreProvider>
        </ResourceScopeProvider>
      </AuthProvider>
    </QueryClientProvider>,
  );
  async function picker() {
    const summary = await screen.findByText("Visibility tracks");
    summary.closest("details")!.open = true;
    return screen.findByLabelText("Saved visibility target");
  }
  return {
    client,
    attempted,
    forwarded,
    target,
    picker,
    mounted,
    get caps() {
      return caps;
    },
    get saved() {
      return compiled();
    },
    setActor: (who: Actor) => {
      actor = who;
    },
    setCapability: (value: unknown, status = 200) => {
      capability = value;
      capabilityStatus = status;
    },
    cookieSwapAtDispatch: () => {
      replaceAtDispatch = true;
    },
    conflictAtServer: () => {
      rejectAtServer = true;
    },
    holdCapability: () =>
      (gate = {
        entered: Promise.withResolvers<void>(),
        release: Promise.withResolvers<void>(),
      }),
    async retireTarget() {
      revision++;
      scene = scene.map((object) =>
        object.id === target
          ? { ...object, name: "Reused ID", group: false }
          : object,
      );
      await Promise.all([
        client.invalidateQueries({
          queryKey: getGetCompiledTrajectoryQueryKey(project),
        }),
        client.invalidateQueries({
          queryKey: getListSceneObjectsQueryKey(project),
        }),
      ]);
    },
  };
}

const click = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));
const select = (element: HTMLElement, value: string) =>
  fireEvent.change(element, { target: { value } });
const time = (index: number) =>
  screen.getByLabelText(`Key ${index} time (seconds)`) as HTMLInputElement;
const save = () =>
  screen.getByRole("button", {
    name: "Save visibility track",
  }) as HTMLButtonElement;

it("selects only saved eligible IDs and sends an exact reviewed replace-list with strict seconds keys", async () => {
  const fixture = setup();
  const target = await fixture.picker();
  expect(
    [...target.querySelectorAll("option")].map((option) => option.value),
  ).toEqual(["", "group", "keep", "reused"]);
  expect(target.querySelector('option[value="reused"]')?.textContent).toBe(
    "Retired placement: reused",
  );
  expect(
    screen.queryByRole("button", { name: "Save visibility track" }),
  ).toBeNull();
  select(target, "group");
  click("Add visibility key");
  expect(save().disabled).toBe(true);
  select(time(1), "6.5");
  select(screen.getByLabelText("Key 1 visibility"), "show");
  click("Add visibility key");
  select(time(2), "6.5");
  expect(save().disabled).toBe(true);
  select(time(2), "0");
  expect(fixture.forwarded).toEqual([]);
  const held = fixture.holdCapability();
  fireEvent.click(save());
  await held.entered.promise;
  fireEvent.submit(save().closest("form")!);
  held.release.resolve();
  await fixture.picker();
  expect(fixture.caps).toBe(2);
  expect(fixture.attempted).toEqual([
    { etag: '"7"', session: sessions.A.session_id, actor: "A" },
  ]);
  expect(fixture.forwarded).toHaveLength(1);
  const tracks = fixture.forwarded[0].patch.visibility_tracks;
  expect(Object.keys(fixture.forwarded[0].patch)).toEqual([
    "visibility_tracks",
  ]);
  expect(tracks.slice(0, 2)).toEqual([keep, retired]);
  expect(tracks[2]).toEqual({
    property: "visible",
    target: { kind: "group", id: "group" },
    enabled: true,
    keys: [
      { id: expect.any(String), time_seconds: 0, value: false },
      { id: expect.any(String), time_seconds: 6.5, value: true },
    ],
  });
  select(await fixture.picker(), "group");
  fireEvent.click(screen.getByLabelText("Enable visibility track"));
  fireEvent.click(save());
  await fixture.picker();
  expect(fixture.forwarded[1]).toEqual({
    etag: '"8"',
    patch: {
      visibility_tracks: [keep, { ...tracks[2], enabled: false }, retired],
    },
  });
});

it("edits one fixed key ID, retains disabled keys, and removes only explicitly selected keys and tracks", async () => {
  const fixture = setup();
  select(await fixture.picker(), "keep");
  expect(
    (screen.getByLabelText("Enable visibility track") as HTMLInputElement)
      .checked,
  ).toBe(false);
  select(time(1), "5.75");
  fireEvent.click(save());
  select(await fixture.picker(), "keep");
  expect(fixture.forwarded[0].patch.visibility_tracks).toEqual([
    { ...keep, keys: [{ ...keep.keys[0], time_seconds: 5.75 }] },
    retired,
  ]);
  click("Remove key 1");
  fireEvent.click(save());
  select(await fixture.picker(), "reused");
  expect(fixture.forwarded[1].patch.visibility_tracks).toEqual([
    { ...keep, keys: [] },
    retired,
  ]);
  expect(screen.queryByLabelText("Enable visibility track")).toBeNull();
  click("Remove visibility track");
  select(await fixture.picker(), "keep");
  expect(fixture.forwarded[2].patch.visibility_tracks).toEqual([
    { ...keep, keys: [] },
  ]);
  click("Remove track…");
  click("Remove visibility track");
  const saved = await fixture.picker();
  expect(saved.querySelector('option[value="reused"]')?.textContent).toBe(
    "Replacement placement (placement)",
  );
  expect(fixture.forwarded.map((entry) => entry.etag)).toEqual([
    '"7"',
    '"8"',
    '"9"',
    '"10"',
  ]);
  expect(fixture.forwarded[3].patch).toEqual({ visibility_tracks: [] });
});

it.each([{}, { visibility_tracks: "true" }, { visibility_tracks: false }])(
  "does not write when fresh support is unconfirmed: %j",
  async (flag) => {
    const fixture = setup();
    select(await fixture.picker(), fixture.target);
    fixture.setCapability({ version: 1, ...flag });
    fireEvent.click(save());
    await screen.findByRole("alert");
    expect(save().disabled).toBe(true);
    expect(fixture.attempted).toEqual([]);
    expect(fixture.forwarded).toEqual([]);
  },
);

it("does not offer visibility authoring to a guest", async () => {
  const fixture = setup({ actor: null });
  await waitFor(() =>
    expect(fixture.client.getQueryData(editorSessionQueryKey)).toBeNull(),
  );
  expect(screen.queryByText("Visibility tracks")).toBeNull();
  expect(fixture.caps).toBe(0);
});

it("does not offer the editor on a version-1 API without visibility support", async () => {
  const fixture = setup({ initialCapability: { version: 1 } });
  await waitFor(() =>
    expect(fixture.client.getQueryData(["visibility-track-capability"])).toBe(
      false,
    ),
  );
  expect(screen.queryByText("Visibility tracks")).toBeNull();
  expect(fixture.attempted).toEqual([]);
});

const capabilityQuery = {
  queryKey: ["visibility-track-capability"],
  exact: true,
};

it.each(["502", "missing flag"] as const)(
  "retains the same visibility draft across capability %s and requires an explicit save",
  async (scenario) => {
    const fixture = setup();
    select(await fixture.picker(), fixture.target);
    click("Add visibility key");
    select(time(1), "3.25");
    select(screen.getByLabelText("Key 1 visibility"), "show");
    const enabled = screen.getByLabelText(
      "Enable visibility track",
    ) as HTMLInputElement;
    fireEvent.click(enabled);
    fixture.setCapability({ version: 1 }, scenario === "502" ? 502 : 200);
    await act(() => fixture.client.refetchQueries(capabilityQuery));

    await waitFor(() =>
      expect(
        screen.queryByRole<HTMLButtonElement>("button", {
          name: "Save visibility track",
        })?.disabled ?? true,
      ).toBe(true),
    );
    expect(
      screen.queryByLabelText<HTMLInputElement>("Key 1 time (seconds)")?.value,
    ).toBe("3.25");
    expect(screen.getByText("Assembly (group)")).not.toBeNull();
    expect(enabled.checked).toBe(false);
    expect(save().disabled).toBe(true);
    fireEvent.click(save());
    fireEvent.submit(save().closest("form")!);

    fixture.setCapability({ version: 1, visibility_tracks: true });
    const held = fixture.holdCapability();
    click("Check visibility support");
    await held.entered.promise;
    expect(save().disabled).toBe(true);
    fireEvent.click(save());
    expect(fixture.attempted).toEqual([]);
    await act(async () => held.release.resolve());
    await waitFor(() => expect(save().disabled).toBe(false));
    expect(time(1).value).toBe("3.25");
    expect(fixture.attempted).toEqual([]);

    fireEvent.click(save());
    await fixture.picker();
    expect(fixture.attempted).toEqual([
      { etag: '"7"', session: sessions.A.session_id, actor: "A" },
    ]);
    expect(fixture.forwarded).toHaveLength(1);
    expect(fixture.forwarded[0].patch.visibility_tracks).toContainEqual({
      property: "visible",
      target: { kind: "group", id: fixture.target },
      enabled: false,
      keys: [{ id: expect.any(String), time_seconds: 3.25, value: true }],
    });
  },
);

it.each(["same pair", "stale pair", "replacement session"] as const)(
  "keeps a capability-blocked removal tied to its original review: %s",
  async (scenario) => {
    const fixture = setup();
    select(await fixture.picker(), "keep");
    click("Remove track…");
    const remove = () =>
      screen.getByRole<HTMLButtonElement>("button", {
        name: "Remove visibility track",
      });
    // Let Save discover the unsupported API itself, before the observer does.
    fixture.setCapability({ version: 1 });
    fireEvent.click(remove());
    await screen.findByRole("alert");
    expect(fixture.forwarded).toEqual([]);
    if (scenario === "stale pair") await act(fixture.retireTarget);
    if (scenario === "replacement session") {
      fixture.setActor("B");
      await act(async () => {
        fixture.client.setQueryData(editorSessionQueryKey, sessions.B);
      });
    }
    fixture.setCapability({ version: 1, visibility_tracks: true });
    await act(() => fixture.client.refetchQueries(capabilityQuery));
    await waitFor(() =>
      expect(
        screen.queryByText(/Visibility support is not confirmed/),
      ).toBeNull(),
    );
    expect(fixture.attempted).toEqual([]);
    if (scenario === "replacement session") {
      await fixture.picker();
      expect(
        screen.queryByRole("button", { name: "Remove visibility track" }),
      ).toBeNull();
    } else if (scenario === "stale pair") {
      expect(remove().disabled).toBe(true);
      fireEvent.submit(remove().closest("form")!);
      expect(fixture.attempted).toEqual([]);
    } else {
      expect(remove().disabled).toBe(false);
      fireEvent.click(remove());
      await fixture.picker();
      expect(fixture.forwarded).toEqual([
        { etag: '"7"', patch: { visibility_tracks: [retired] } },
      ]);
    }
  },
);

it("does not carry an in-flight save across a separate capability recheck", async () => {
  const fixture = setup();
  select(await fixture.picker(), fixture.target);
  click("Add visibility key");
  select(time(1), "3.25");
  const pendingSave = fixture.holdCapability();
  fireEvent.click(save());
  await pendingSave.entered.promise;
  fixture.setCapability({ version: 1 });
  await act(() => fixture.client.refetchQueries(capabilityQuery));
  fixture.setCapability({ version: 1, visibility_tracks: true });
  await act(() => fixture.client.refetchQueries(capabilityQuery));
  await act(async () => pendingSave.release.resolve());
  await waitFor(() =>
    expect((save().closest("fieldset") as HTMLFieldSetElement).disabled).toBe(
      false,
    ),
  );
  expect(time(1).value).toBe("3.25");
  expect(fixture.attempted).toEqual([]);
  fireEvent.click(save());
  await fixture.picker();
  expect(fixture.forwarded).toHaveLength(1);
});

it.each([
  "cookie replacement",
  "logout",
  "observed ABA",
  "unmount",
  "target retires",
])("does not dispatch after %s while capability is held", async (change) => {
  const fixture = setup();
  select(await fixture.picker(), fixture.target);
  click("Add visibility key");
  select(time(1), "3.25");
  const held = fixture.holdCapability();
  fireEvent.click(save());
  await held.entered.promise;
  if (change === "cookie replacement") fixture.setActor("B");
  if (change === "logout") fixture.setActor(null);
  if (change === "unmount") fixture.mounted.unmount();
  if (change === "target retires") await act(fixture.retireTarget);
  if (change === "observed ABA") {
    await act(async () => {
      fixture.client.setQueryData(editorSessionQueryKey, sessions.B);
      fixture.client.setQueryData(editorSessionQueryKey, sessions.A);
    });
  }
  await act(async () => held.release.resolve());
  if (change !== "unmount") {
    await screen.findByRole("alert");
    expect(save().disabled).toBe(true);
    expect(time(1).value).toBe("3.25");
  }
  expect(fixture.attempted).toEqual([]);
  expect(fixture.forwarded).toEqual([]);
  expect(fixture.saved.timeline.visibility_tracks).toEqual([keep]);
});

it.each(["cookie swap at proxy", "server revision conflict"])(
  "does not commit or retry on %s",
  async (scenario) => {
    const fixture = setup();
    select(await fixture.picker(), fixture.target);
    if (scenario === "cookie swap at proxy") fixture.cookieSwapAtDispatch();
    else fixture.conflictAtServer();
    fireEvent.click(save());
    await screen.findByRole("alert");
    expect(fixture.attempted).toHaveLength(1);
    expect(fixture.attempted[0].etag).toBe('"7"');
    expect(fixture.forwarded).toHaveLength(
      scenario === "cookie swap at proxy" ? 0 : 1,
    );
    expect(save().disabled).toBe(true);
    expect(fixture.saved.revision).toBe(7);
  },
);

it.skipIf(!realURL)(
  "saves one visible step on the saved group through Next and real HTTP",
  async () => {
    const fixture = setup({ real: true });
    select(await fixture.picker(), fixture.target);
    click("Add visibility key");
    select(time(1), "2.5");
    fireEvent.click(save());
    await fixture.picker();
    expect(fixture.attempted).toHaveLength(1);
    expect(fixture.forwarded).toHaveLength(1);
    expect(fixture.forwarded[0].etag).toBe(process.env.CP_VISIBILITY_UI_ETAG);
    expect(fixture.forwarded[0].patch.visibility_tracks).toContainEqual({
      property: "visible",
      target: { kind: "group", id: fixture.target },
      enabled: true,
      keys: [{ id: expect.any(String), time_seconds: 2.5, value: false }],
    });
  },
);
