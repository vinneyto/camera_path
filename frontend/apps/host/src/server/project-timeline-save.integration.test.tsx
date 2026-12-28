// @vitest-environment happy-dom
import React from "react";
import { request as httpRequest } from "node:http";
import { usePatchProjectTimeline } from "@camera-path/actions";
import { rememberProjectRevision } from "@camera-path/api/client/orval-fetch";
import { AuthProvider, useAuth } from "@camera-path/api/identity/auth-provider";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import {
  createEditorStore,
  EditorStoreProvider,
  ResourceScopeProvider,
} from "@camera-path/store";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import { PATCH, GET } from "@/app/api/v1/[...path]/route";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectTimelineEditor } from "../../../../packages/features/playback/src/ui/project-timeline-editor";

const origin = "https://timeline.test";
const backend = process.env.CP_TIMELINE_SAVE_BACKEND ?? "http://127.0.0.1:8000";
const project = process.env.CP_TIMELINE_SAVE_PROJECT ?? "timeline-save";
const root = `/api/v1/projects/${project}`;
const timelinePath = `${root}/timeline`;
const compiledPath = `${root}/trajectory/compiled`;
const sessionPath = "/api/v1/auth/session";
const capabilityPath = "/api/v1/capabilities/project-timeline";
const token = {
  A: process.env.CP_TIMELINE_SAVE_A ?? "fixture-a",
  B: process.env.CP_TIMELINE_SAVE_B ?? "fixture-b",
};
const sessions = {
  A: {
    session_id: "00000000-0000-4000-8000-000000000001",
    user_id: "a",
    username: "a",
  },
  B: {
    session_id: "00000000-0000-4000-8000-000000000002",
    user_id: "b",
    username: "b",
  },
};
type Actor = keyof typeof sessions | null;

async function loopback(url: URL, init: RequestInit) {
  expect(url.hostname).toBe("127.0.0.1");
  const body = init.body ? await new Response(init.body).text() : undefined;
  return new Promise<Response>((resolve, reject) => {
    const request = httpRequest(
      url.href,
      {
        method: init.method,
        headers: Object.fromEntries(new Headers(init.headers)),
      },
      (reply) => {
        const chunks: Buffer[] = [];
        reply.on("data", (chunk: Buffer) => chunks.push(chunk));
        reply.on("error", reject);
        reply.on("end", () =>
          resolve(
            new Response(Buffer.concat(chunks).toString(), {
              status: reply.statusCode,
              headers: new Headers(
                reply.rawHeaders.reduce<[string, string][]>(
                  (pairs, name, i, values) => {
                    if (i % 2 === 0) pairs.push([name, values[i + 1]]);
                    return pairs;
                  },
                  [],
                ),
              ),
            }),
          ),
        );
      },
    );
    request.setTimeout(5000, () =>
      request.destroy(new Error("Loopback request timed out")),
    );
    request.on("error", reject);
    request.end(body);
  });
}

function fixtureTrajectory(): CompiledTrajectory {
  return {
    project_id: project,
    revision: 7,
    duration_seconds: 0,
    position_segments: [],
    total_length: 0,
    arc_length_table: [],
    warnings: [],
    motion_profile: { default_speed: 1, keyframes: [] },
    camera_track: {
      default_aim: { kind: "follow_path", direction: "forward" },
      default_orientation: { yaw_deg: 0, pitch_deg: 0, roll_deg: 0 },
      world_up: [0, 1, 0],
      keyframes: [],
      orientation_keyframes: [],
      depth_of_field_keyframes: [],
    },
    timeline: {
      duration_seconds: 10,
      camera_progress: {
        kind: "camera_progress",
        enabled: true,
        keys: [{ id: "progress", time_seconds: 3, progress: 0.6 }],
      },
      orientation: {
        kind: "camera_orientation",
        keys: [
          {
            id: "orientation",
            time_seconds: 3,
            orientation: { yaw_deg: 30, pitch_deg: 15, roll_deg: 2 },
          },
        ],
      },
      depth_of_field: {
        kind: "depth_of_field",
        keys: [
          {
            id: "focus",
            time_seconds: 3,
            bokeh_scale: 6,
            focus_range_scale: 0.25,
            focus: { kind: "center_weighted_9" },
          },
          { id: "other", time_seconds: 8, bokeh_scale: 20 },
        ],
      },
    },
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function setup() {
  let saved = fixtureTrajectory();
  let editor: Actor = "A";
  let beforeWrite: (() => void) | undefined;
  const browserWrites: { match: string | null; editor: Actor }[] = [];
  const forwarded: { match: string | null; editor: Actor }[] = [];
  const capability = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  let holdCapability = false;
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: 3 },
    },
  });
  const store = createEditorStore();
  function Providers({
    children,
    projectId = project,
  }: React.PropsWithChildren<{ projectId?: string }>) {
    return (
      <QueryClientProvider client={client}>
        <AuthProvider>
          <ResourceScopeProvider projectId={projectId}>
            <EditorStoreProvider store={store}>{children}</EditorStoreProvider>
          </ResourceScopeProvider>
        </AuthProvider>
      </QueryClientProvider>
    );
  }
  async function upstream(url: URL, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    const bearer = headers.get("Authorization");
    const actor =
      bearer === `Bearer ${token.A}`
        ? "A"
        : bearer === `Bearer ${token.B}`
          ? "B"
          : null;
    if (init.method === "PATCH") {
      forwarded.push({ match: headers.get("If-Match"), editor: actor });
      expect(
        [...headers.keys()].some((name) => name.startsWith("x-camera-path")),
      ).toBe(false);
    }
    if (process.env.CP_TIMELINE_SAVE_BACKEND) return loopback(url, init);
    if (url.pathname === sessionPath)
      return actor
        ? Response.json(sessions[actor])
        : Response.json({}, { status: 401 });
    if (url.pathname === capabilityPath) return Response.json({ version: 1 });
    if (url.pathname.endsWith("/scene-points")) return Response.json([]);
    if (url.pathname === timelinePath && init.method === "PATCH") {
      if (!actor) return Response.json({}, { status: 401 });
      if (headers.get("If-Match") !== `"${saved.revision}"`)
        return Response.json(
          { detail: "Project revision conflict" },
          { status: 409 },
        );
      const patch = await new Response(init.body).json();
      saved = {
        ...saved,
        revision: saved.revision + 1,
        timeline: { ...saved.timeline!, ...patch },
      };
    }
    return Response.json(saved, { headers: { ETag: `"${saved.revision}"` } });
  }
  vi.stubEnv("CAMERA_PATH_BACKEND_URL", backend);
  vi.stubGlobal(
    "fetch",
    async (input: string | URL, init: RequestInit = {}) => {
      if (input instanceof URL && input.origin === backend)
        return upstream(input, init);
      const url = new URL(input, origin);
      const method = init.method ?? "GET";
      const headers = new Headers(init.headers);
      expect(init.cache).toBe("no-store");
      if (url.pathname === capabilityPath && holdCapability) {
        holdCapability = false;
        requested.resolve();
        await capability.promise;
      }
      if (method === "PATCH") {
        beforeWrite?.();
        browserWrites.push({ match: headers.get("If-Match"), editor });
      }
      const request = new NextRequest(url.href, {
        method,
        headers: Object.fromEntries(headers),
        body: init.body,
      });
      request.headers.set("Origin", origin);
      if (editor) request.cookies.set("camera-path-session", token[editor]);
      const response = await (method === "PATCH"
        ? PATCH(request)
        : GET(request));
      expect(response.headers.has("Set-Cookie")).toBe(false);
      return response;
    },
  );
  const read = async () => {
    const response = await upstream(new URL(compiledPath, backend));
    expect(response.ok).toBe(true);
    return {
      data: (await response.json()) as CompiledTrajectory,
      tag: response.headers.get("ETag")!,
    };
  };
  const independent = async (patch: object) => {
    const { tag } = await read();
    const response = await upstream(new URL(timelinePath, backend), {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token.B}`,
        "If-Match": tag,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(patch),
    });
    expect(response.status).toBe(200);
    return read();
  };
  return {
    Providers,
    store,
    client,
    read,
    independent,
    browserWrites,
    forwarded,
    requested,
    capability,
    hold: () => {
      holdCapability = true;
    },
    setEditor: (next: Actor) => {
      editor = next;
    },
    replaceAtDispatch: () => {
      beforeWrite = () => {
        editor = "B";
      };
    },
  };
}

it.each([
  "same",
  "replaced",
  "logout",
  "observed ABA",
  "project ABA",
  "unmounted",
  "at dispatch",
])("binds the mounted save to the original session: %s", async (scenario) => {
  const fixture = setup();
  const { Providers, client, browserWrites, forwarded } = fixture;
  const scope = { projectId: project };
  const wrapper = ({ children }: React.PropsWithChildren) => (
    <Providers projectId={scope.projectId}>{children}</Providers>
  );
  const { result, rerender, unmount } = renderHook(
    () => ({ mutation: usePatchProjectTimeline(), auth: useAuth() }),
    { wrapper },
  );
  await waitFor(() => {
    expect(result.current.auth.error).toBeNull();
    expect(result.current.auth.canEdit).toBe(true);
  });
  const original = await fixture.read();
  rememberProjectRevision(project, original.data.revision + 20);
  fixture.hold();
  let outcome!: Promise<unknown>;
  act(() => {
    outcome = result.current.mutation
      .mutateAsync({
        revision: original.data.revision,
        patch: { duration_seconds: 12 },
      })
      .catch((error: unknown) => error);
  });
  await fixture.requested.promise;
  if (scenario === "replaced") fixture.setEditor("B");
  if (scenario === "logout") fixture.setEditor(null);
  if (scenario === "at dispatch") fixture.replaceAtDispatch();
  if (scenario === "unmounted") unmount();
  if (scenario === "project ABA") {
    scope.projectId = `${project}-other`;
    rerender();
    scope.projectId = project;
    rerender();
  }
  if (scenario === "observed ABA") {
    const originalAuthority = result.current.auth.editorSettingsAuth.read();
    for (const actor of ["B", "A"] as const) {
      fixture.setEditor(actor);
      await act(() =>
        client.refetchQueries({ queryKey: editorSessionQueryKey }),
      );
    }
    expect(result.current.auth.editorSettingsAuth.read()).not.toBe(
      originalAuthority,
    );
  }
  let settled: unknown;
  await act(async () => {
    fixture.capability.resolve();
    settled = await outcome;
  });
  const after = await fixture.read();
  console.info(
    JSON.stringify({
      scenario,
      original: original.tag,
      after: after.tag,
      browserWrites,
      forwarded,
      duration: after.data.timeline?.duration_seconds,
    }),
  );
  if (scenario === "same") {
    expect(settled).toMatchObject({ status: 200 });
    expect(browserWrites).toEqual([{ match: original.tag, editor: "A" }]);
    expect(forwarded).toEqual(browserWrites);
    expect(after.data.timeline?.duration_seconds).toBe(12);
  } else {
    expect(browserWrites).toEqual(
      scenario === "at dispatch" ? [{ match: original.tag, editor: "B" }] : [],
    );
    expect(forwarded).toEqual([]);
    expect(after).toEqual(original);
    expect(settled).toBeInstanceOf(Error);
    if (scenario === "at dispatch")
      expect(result.current.auth.canEdit).toBe(true);
  }
});

it("retains the range draft when an independently saved bokeh arrives", async () => {
  const fixture = setup();
  const { Providers, browserWrites, forwarded } = fixture;
  const original = await fixture.read();
  const focus = original.data.timeline!.depth_of_field;
  if (!focus || focus === "legacy") throw new Error("Focus track required");
  const editor = (trajectory: CompiledTrajectory) => (
    <Providers>
      <ProjectTimelineEditor
        trajectory={trajectory}
        duration={10}
        onSeek={() => {}}
      />
    </Providers>
  );
  const view = render(editor(original.data));
  await waitFor(() =>
    expect(fixture.client.getQueryData(editorSessionQueryKey)).toMatchObject({
      username: expect.any(String),
    }),
  );
  fireEvent.click(screen.getByText("Timeline settings"));
  fireEvent.click(screen.getByRole("button", { name: "3 s · bokeh 6" }));
  const range = () => screen.getByLabelText("Focus range") as HTMLInputElement;
  const save = () =>
    screen.getByRole("button", { name: "Save depth of field key" });
  fireEvent.change(range(), { target: { value: "0.5" } });
  const concurrent = await fixture.independent({
    depth_of_field: {
      ...focus,
      keys: focus.keys.map(({ focus_position: _position, ...key }) =>
        key.id === "focus" ? { ...key, bokeh_scale: 12 } : key,
      ),
    },
  });
  view.rerender(editor(concurrent.data));
  screen.getByRole("button", { name: "3 s · bokeh 12" });
  await act(async () => {
    fireEvent.click(save());
  });
  await waitFor(() => expect(save().closest("fieldset")?.disabled).toBe(false));
  const blocked = await fixture.read();
  console.info(
    JSON.stringify({
      scenario: "focus refresh",
      original: original.tag,
      concurrent: concurrent.tag,
      blocked: blocked.tag,
      browserWrites,
      forwarded,
      depth: blocked.data.timeline?.depth_of_field,
    }),
  );
  expect(blocked).toEqual(concurrent);
  expect(browserWrites).toEqual([]);
  expect(range().value).toBe("0.5");
  expect(screen.getByRole("status").textContent).toMatch(/changed/i);
  fireEvent.click(screen.getByRole("button", { name: "Rebase draft" }));
  expect(browserWrites).toEqual([]);
  expect(range().value).toBe("0.5");
  expect((screen.getByLabelText("Bokeh") as HTMLInputElement).value).toBe("12");
  await act(async () => {
    fireEvent.click(save());
  });
  await waitFor(() => {
    expect(screen.queryByRole("alert")).toBeNull();
    expect(browserWrites).toEqual([{ match: concurrent.tag, editor: "A" }]);
    expect(save().closest("fieldset")?.disabled).toBe(false);
  });
  const expected = {
    ...focus,
    keys: focus.keys.map((key) =>
      key.id === "focus"
        ? { ...key, bokeh_scale: 12, focus_range_scale: 0.5 }
        : key,
    ),
  };
  await waitFor(async () =>
    expect((await fixture.read()).data.timeline!.depth_of_field).toEqual(
      expected,
    ),
  );
});

it.each([
  [
    "orientation removed",
    "Orientation time (s)",
    "Yaw (°)",
    "42",
    "Save orientation key",
  ],
  [
    "progress replaced",
    "Time (s)",
    "Progress (0–1)",
    "0.8",
    "Save progress key",
  ],
  [
    "focus replaced",
    "Focus time (s)",
    "Focus range",
    "0.5",
    "Save depth of field key",
  ],
] as const)(
  "does not repurpose the draft after %s",
  async (scenario, time, field, value, submit) => {
    const fixture = setup();
    const { Providers } = fixture;
    const original = await fixture.read();
    const editor = (trajectory: CompiledTrajectory) => (
      <Providers>
        <ProjectTimelineEditor
          trajectory={trajectory}
          duration={10}
          onSeek={() => {}}
        />
      </Providers>
    );
    const view = render(editor(original.data));
    fireEvent.click(screen.getByText("Timeline settings"));
    fireEvent.change(screen.getByLabelText(time, { exact: true }), {
      target: { value: "3" },
    });
    fireEvent.change(screen.getByLabelText(field, { exact: true }), {
      target: { value },
    });
    const change =
      scenario === "orientation removed"
        ? { orientation: { kind: "camera_orientation", keys: [] } }
        : scenario === "progress replaced"
          ? {
              camera_progress: {
                kind: "camera_progress",
                keys: [{ id: "new", time_seconds: 3, progress: 0.4 }],
              },
            }
          : {
              depth_of_field: {
                kind: "depth_of_field",
                keys: [{ id: "new", time_seconds: 3, bokeh_scale: 19 }],
              },
            };
    const concurrent = await fixture.independent(change);
    view.rerender(editor(concurrent.data));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: submit }));
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: submit }).closest("fieldset")
          ?.disabled,
      ).toBe(false),
    );
    const after = await fixture.read();
    expect(fixture.browserWrites).toEqual([]);
    expect(after).toEqual(concurrent);
    expect(
      (screen.getByLabelText(field, { exact: true }) as HTMLInputElement).value,
    ).toBe(value);
    expect(screen.queryByRole("button", { name: "Rebase draft" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Discard draft" }));
    expect(fixture.browserWrites).toEqual([]);
  },
);
