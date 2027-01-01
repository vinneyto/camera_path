// @vitest-environment happy-dom
import { ContextMenuProvider } from "@camera-path/ui-kit/context-menu-provider";
import { readDesktopCommentSelection } from "@camera-path/store";
import {
  createEditorActions,
  EditorActionsProvider,
  useConvertSceneMarker,
} from "@camera-path/actions";
import { CommentDispatchBlockedError } from "@camera-path/actions/mutations/comment-pins/comment-dispatch-blocked-error";
import { SceneWriteRetiredError } from "@camera-path/actions/use-scene-write-mutation";
import { useGetProject } from "@camera-path/api/client/generated/client";
import {
  forgetProjectRevision,
  getLatestObservedProjectRevision,
  getProjectRevision,
  rememberProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { projectKeys } from "@camera-path/api/project/project-keys";
import { useProjectUpdates } from "@camera-path/api/project/use-project-updates";
import { useCommentPins } from "@camera-path/api/resources/use-comment-pins";
import {
  useDesktopCommentFrame,
  useViewportServices,
  ViewportProvider,
} from "@camera-path/scene-runtime/viewport/viewport-provider";
import {
  createEditorStore,
  EditorStoreProvider,
  ResourceScopeProvider,
  useDesktopCommentSelection,
} from "@camera-path/store";
import type {
  CommentPin,
  CommentSceneView,
  CommentAnnotationCreate,
  CommentFileUpload,
  CommentPreviewHit,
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
  within,
} from "@testing-library/react";
import { useLayoutEffect } from "react";
import { PerspectiveCamera, Vector3 } from "three";
import { readSceneFrameMetadata } from "@camera-path/scene-runtime/viewport/read-scene-frame-metadata";
import { ViewportFrameCapture } from "@camera-path/scene-runtime/viewport/viewport-frame-capture";
import { applyCameraViewOffset } from "@camera-path/feature-camera-view/lib/apply-camera-view-offset";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { MobilePointOverlay } from "../mobile/mobile-point-overlay";
import { DesktopCommentOverlay } from "./desktop-comment-overlay";

const identity = vi.hoisted(() => ({
  canEdit: true,
  mobile: false,
  userId: "editor-id",
}));
vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => identity,
}));
vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => identity.mobile,
}));

const projectId = "thread-project";
const root = `/api/v1/projects/${projectId}`;
const pinsUrl = `${root}/comment-pins`;
const linkedProjects = [
  { id: projectId, name: "Current project" },
  { id: "184a49c9-1547-4e31-bd6f-4ade6460e99d", name: "Reference one" },
  { id: "d7e8ce39-47f0-47a3-8f25-d03783b0e98f", name: "Reference two" },
];

function chooseAttachment(name: string) {
  const trigger = screen.getByRole("button", { name: "Add attachment" });
  fireEvent.keyDown(trigger, { key: "Enter" });
  fireEvent.click(screen.getByRole("menuitem", { name }));
}

function startScreenshot() {
  fireEvent.click(screen.getByRole("button", { name: "Screenshot" }));
}

it("opens one keyboard-accessible attachment menu without submitting the comment", async () => {
  const scene = setup();
  scene.open(pinA.id);
  await screen.findByText("Editor reply A");
  expect(screen.getByRole("button", { name: "Screenshot" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Attach file" })).toBeNull();
  const trigger = screen.getByRole("button", { name: "Add attachment" });
  const sendButton = screen.getByRole("button", { name: "Send comment" });
  expect(trigger.parentElement?.classList.contains("mr-auto")).toBe(true);
  expect(sendButton.classList.contains("rounded-full")).toBe(true);
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "Enter" });
  const menu = await screen.findByRole("menu");
  expect(menu.getAttribute("data-align")).toBe("start");
  const items = [
    ["Attach file", "paperclip"],
    ["Link another project", "link-2"],
  ].map(([name, icon]) => {
    const item = within(menu).getByRole("menuitem", { name });
    const leadingIcon = item.firstElementChild;
    expect(leadingIcon?.getAttribute("aria-hidden")).toBe("true");
    expect(leadingIcon?.querySelector(`svg.lucide-${icon}`)).toBeTruthy();
    return item;
  });
  expect(within(menu).getAllByRole("menuitem")).toEqual(items);
  fireEvent.click(
    screen.getByRole("menuitem", { name: "Link another project" }),
  );
  const picker = await screen.findByRole("dialog", {
    name: "Link another project",
  });
  const first = await within(picker).findByRole("button", {
    name: "Reference one",
  });
  expect(within(picker).queryByText("Current project")).toBeNull();
  fireEvent.click(first);
  expect(
    screen
      .getByText("Reference one")
      .closest('[aria-label="Pending project link"]'),
  ).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  chooseAttachment("Link another project");
  const cancel = await screen.findByRole("button", { name: "Cancel" });
  fireEvent.keyDown(cancel, { key: "Escape" });
  expect(
    screen.queryByRole("dialog", { name: "Link another project" }),
  ).toBeNull();
  expect(
    within(
      screen.getByRole("group", { name: "Pending project link" }),
    ).getByText("Reference one"),
  ).toBeTruthy();
  chooseAttachment("Link another project");
  fireEvent.click(await screen.findByRole("button", { name: "Reference two" }));
  expect(screen.queryByText("Reference one")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Remove project link" }));
  expect(
    screen.queryByRole("group", { name: "Pending project link" }),
  ).toBeNull();
  chooseAttachment("Link another project");
  fireEvent.click(await screen.findByRole("button", { name: "Reference two" }));
  expect(scene.writes).toEqual([]);
  type("See this project");
  fireEvent.click(send());
  const link = await screen.findByRole("link", { name: "Reference two" });
  expect(link.getAttribute("href")).toBe(`/projects/${linkedProjects[2].id}`);
  expect(scene.writes[0].body).toMatchObject({
    text: "See this project",
    linked_project_id: linkedProjects[2].id,
  });
  expect(scene.writes[0].body).not.toHaveProperty("linked_project");
  expect(
    screen.queryByRole("group", { name: "Pending project link" }),
  ).toBeNull();
});
const pinA: CommentPin = {
  id: "pin-a",
  position: [1, 0, 0],
  text: "Note A",
  scene_object_id: null,
  status: "not_in_progress",
};
const pinB: CommentPin = {
  id: "pin-b",
  position: [2, 0, 0],
  text: "Note B",
  scene_object_id: null,
  status: "not_in_progress",
};
const testClients: QueryClient[] = [];

function message(id: string, text: string): CommentThreadMessage {
  return {
    id,
    text,
    created_at: null,
    edited_at: null,
    is_solution: false,
    author_id: null,
    attachments: [],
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

function Scene({
  observePins,
  observeProject,
  capture,
  captureGate,
  capturedMarkerX,
  alwaysReframe,
  captureMetadata,
  exposeFrameCapture,
  poseX,
}: {
  observePins: boolean;
  observeProject: boolean;
  capture: boolean;
  captureGate?: Promise<void>;
  capturedMarkerX?: number;
  alwaysReframe: boolean;
  captureMetadata: boolean;
  exposeFrameCapture: (capture: ViewportFrameCapture) => void;
  poseX: number;
}) {
  useProjectUpdates(projectId, true);
  useGetProject(projectId, { query: { enabled: observeProject } });
  const frame = useDesktopCommentFrame();
  const { frameCapture, commentComposer } = useViewportServices();
  useLayoutEffect(() => {
    exposeFrameCapture(frameCapture);
  }, [exposeFrameCapture, frameCapture]);
  const selection = useDesktopCommentSelection();
  useLayoutEffect(() => {
    if (selection?.kind === "surface" && selection.browserDraft)
      commentComposer.bindDraft(selection, () => {});
  }, [commentComposer, selection]);
  const pins = useCommentPins(observePins);
  const conversion = useConvertSceneMarker();
  const camera = new PerspectiveCamera(55, 800 / 600, 0.1, 100);
  camera.position.set(poseX, 0, 6);
  camera.lookAt(2, 0, 0);
  camera.updateMatrixWorld();
  applyCameraViewOffset(
    camera,
    800,
    600,
    0,
    undefined,
    frame
      ? {
          ...frame,
          position: new Vector3(...frame.position),
          markerHalfWidth: frame.markerHalfExtent,
          markerHalfHeight: frame.markerHalfExtent,
          alwaysReframe,
        }
      : undefined,
  );
  const projectedPreviewX =
    (new Vector3(
      pinA.position[0],
      pinA.position[1] + 1,
      pinA.position[2],
    ).project(camera).x +
      1) *
    400;
  useLayoutEffect(() => {
    if (!capture && !captureMetadata) return;
    return frameCapture.connect(() => {
      if (!capture) return;
      const accept = () =>
        frameCapture.accept(() => ({
          css_width: 500,
          css_height: 300,
          ndc_depth: "minus_one_to_one",
          projection_matrix: Array.from({ length: 16 }, (_, i) =>
            Number(i % 5 === 0),
          ),
          view_matrix: Array.from({ length: 16 }, (_, i) =>
            Number(i % 5 === 0),
          ),
          pixels: Object.assign(document.createElement("canvas"), {
            width: 750,
            height: 450,
          }),
          markerOverlays:
            capturedMarkerX === undefined
              ? undefined
              : [
                  {
                    x: capturedMarkerX,
                    y: 0.5,
                    element: Object.assign(document.createElement("span"), {
                      textContent: "Captured marker",
                    }),
                  },
                ],
        }));
      if (captureGate) void captureGate.then(accept);
      else accept();
    });
  }, [capture, captureGate, capturedMarkerX, captureMetadata, frameCapture]);
  useLayoutEffect(() => {
    if (!captureMetadata) return;
    const rendered = document.createElement("canvas");
    rendered.width = 1600;
    rendered.height = 1200;
    rendered.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
    frameCapture.recordView(readSceneFrameMetadata(rendered, camera));
  });
  return (
    <>
      <button
        onClick={() =>
          conversion.mutate({
            request: {
              destination: "anchor",
              marker_id: pinA.id,
              client_conversion_id: "549af9b4-a8fd-43ab-9c2c-dfbc7a8706a7",
              lift: 1,
            },
            revision: '"4"',
            sourcePosition: pinA.position,
          })
        }
      >
        Raise pin A
      </button>
      <output data-testid="projected-preview-x">{projectedPreviewX}</output>
      <button>Scene control</button>
      <button>Other control</button>
      <button id={`desktop-comment-pin-${pinA.id}`}>Pin A marker</button>
      <output data-testid="comment-frame">{frame?.position.join(",")}</output>
      <output data-testid="comment-frame-dock">
        {frame ? [frame.side, frame.left, frame.right].join(",") : ""}
      </output>
      <output data-testid="comment-frame-marker-half-extent">
        {frame?.markerHalfExtent}
      </output>
      {pins.data?.status === 200 &&
        pins.data.data.map(({ id }) => <span key={id}>Scene marker {id}</span>)}
      <DesktopCommentOverlay />
      {identity.mobile && <MobilePointOverlay />}
    </>
  );
}

function setup({
  observePins = false,
  observeProject = false,
  capture = false,
  captureGate = undefined as Promise<void> | undefined,
  capturedMarkerX = undefined as number | undefined,
  alwaysReframe = false,
  captureMetadata = false,
  publicReads = false,
} = {}) {
  let poseX = 2;
  let revision = 4;
  let cameraRenderer: ViewportFrameCapture;
  function exposeFrameCapture(capture: ViewportFrameCapture) {
    cameraRenderer = capture;
  }
  function presentCameraFrame() {
    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, 300, 150);
    const { playback } = store.getState();
    cameraRenderer.recordView(
      readSceneFrameMetadata(canvas, new PerspectiveCamera()),
      playback.elapsed,
      undefined,
      { playback },
    );
  }
  const groupRenderer = new ViewportFrameCapture();
  function presentGroupFrame() {
    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, 300, 150);
    groupRenderer.recordView(
      readSceneFrameMetadata(canvas, new PerspectiveCamera()),
    );
  }
  groupRenderer.connect(() => {});
  presentGroupFrame();
  let nextError:
    | "unsent"
    | "network"
    | "server"
    | "stale"
    | "missing"
    | "too-large"
    | "session-unverified"
    | "other-reference-conflict"
    | undefined;
  const availableProjects = [...linkedProjects];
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
  const submission = new Map<
    string,
    { saved: CommentThreadSubmission; precondition: string | null }
  >();
  const wireBodies: string[] = [];
  const writes: {
    url: string;
    revision: string | null;
    sessionId?: string;
    body: {
      text: string;
      position?: number[];
      scene_object_id?: string | null;
      preview_hit?: CommentPreviewHit;
      client_message_id: string;
      annotation?: CommentAnnotationCreate;
      file_attachments?: CommentFileUpload[];
      linked_project_id?: string;
      scene_view?: CommentSceneView;
    };
  }[] = [];
  const reads: string[] = [];
  const receiptReads: string[] = [];
  const deletes: { url: string; revision: string | null }[] = [];
  const delayedThreads = new Map<string, Promise<void>>();
  const failedThreadReads = new Set<string>();
  const heldThreadSnapshots = new Map<string, Promise<void>>();
  let delayedWrite: Promise<void> | undefined;
  let delayedReceipt: Promise<void> | undefined;
  let delayedPinRefresh: Promise<void> | undefined;
  let deleteError: string | undefined;
  let failPinRefresh = false;
  function json(body: unknown, status = 200) {
    return Response.json(body, { status, headers: { ETag: `"${revision}"` } });
  }
  vi.stubGlobal("EventSource", TestEventSource);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, options: RequestInit) => {
      if (options.method === "GET") {
        reads.push(input);
        if (input === "/api/v1/projects") return json(availableProjects);
        if (input === pinsUrl) {
          if (delayedPinRefresh) await delayedPinRefresh;
          return failPinRefresh
            ? json({ detail: "Failed to refresh pins" }, 503)
            : json([...threads.values()].map(({ pin }) => pin));
        }
        if (input === root) return json({ id: projectId, revision });
        if (input === `${root}/scene-objects`) return json([]);
        if (input.startsWith(`${pinsUrl}/thread-receipts/`)) {
          receiptReads.push(input);
          expect(
            new Headers(options.headers).get("X-Camera-Path-Comment-Session"),
          ).toBeTruthy();
          const found = submission.get(input.split("/").at(-1)!);
          const pin = found && threads.get(found.saved.pin.id)?.pin;
          const response = pin
            ? json(pin)
            : Response.json(
                { detail: "Comment receipt not found" },
                { status: 404 },
              );
          if (delayedReceipt) await delayedReceipt;
          return response;
        }
        const publicPinId = input.match(
          /\/comment-pins\/([^/]+)\/public-thread$/,
        )?.[1];
        if (publicPinId) {
          expect(options.credentials).toBe("omit");
          if (!publicReads) return json({ detail: "Not Found" }, 404);
          const current = threads.get(publicPinId);
          if (!current) return json({ detail: "Comment pin not found" }, 404);
          return json({
            pin: current.pin,
            messages: current.messages.map(({ id, text, is_solution }) => ({
              id,
              text,
              is_solution,
              attachments: [],
            })),
          });
        }
        const pinId = input.match(/\/comment-pins\/([^/]+)\/thread$/)?.[1];
        if (pinId && threads.has(pinId)) {
          const held = heldThreadSnapshots.get(pinId);
          if (held) {
            heldThreadSnapshots.delete(pinId);
            const snapshot = json(threads.get(pinId));
            await held;
            return snapshot;
          }
          const delayed = delayedThreads.get(pinId);
          if (delayed) await delayed;
          if (failedThreadReads.has(pinId))
            return json({ detail: "Failed to refresh thread" }, 503);
          return json(threads.get(pinId));
        }
        if (pinId) return json({ detail: "Comment pin not found" }, 404);
      }
      if (options.method === "DELETE") {
        deletes.push({
          url: input,
          revision: new Headers(options.headers).get("If-Match"),
        });
        if (delayedWrite) await delayedWrite;
        if (deleteError) return json({ detail: deleteError }, 409);
        const id = input.match(/\/comment-pins\/([^/]+)$/)?.[1];
        if (!id || !threads.delete(id))
          throw Error(`Unexpected delete: ${input}`);
        return new Response(null, {
          status: 204,
          headers: { ETag: `"${++revision}"` },
        });
      }
      if (options.method === "POST" && input === `${pinsUrl}/convert`) {
        threads.delete(pinA.id);
        const receipt = json({
          marker_id: pinA.id,
          destination: "anchor",
          applied_revision: ++revision,
          marker: {
            id: pinA.id,
            label: pinA.text,
            surface_position: pinA.position,
            surface_normal: [0, 1, 0],
            lift: 1,
            lift_axis: "world_up",
          },
        });
        if (delayedReceipt) await delayedReceipt;
        return receipt;
      }
      if (options.method === "POST") {
        const headers = new Headers(options.headers);
        const sessionId = headers.get("X-Camera-Path-Comment-Session");
        const reviewed = input.endsWith("/reviewed-send");
        if (reviewed) expect(sessionId).not.toBeNull();
        const destination = input.replace(/\/reviewed-send$/, "");
        wireBodies.push(String(options.body));
        const body = JSON.parse(
          String(options.body),
        ) as (typeof writes)[number]["body"];
        writes.push({
          url: input,
          revision: headers.get("If-Match"),
          ...(sessionId && { sessionId }),
          body,
        });
        if (delayedWrite) await delayedWrite;
        const error = nextError;
        nextError = undefined;
        if (error === "session-unverified") {
          expect(sessionId).not.toBeNull();
          return json({ code: "reviewed_comment_session_unverified" }, 409);
        }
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
        if (error === "too-large")
          return new Response("Payload too large", { status: 413 });
        if (error === "unsent")
          throw new TypeError("Request did not reach server");
        const precondition = new Headers(options.headers).get("If-Match");
        const previous = submission.get(body.client_message_id);
        if (
          precondition !== `"${revision}"` &&
          precondition !== previous?.precondition
        ) {
          return json(
            { code: "revision_conflict", detail: "Stale revision" },
            409,
          );
        }
        if (previous) {
          const { saved } = previous;
          if (!threads.has(saved.pin.id))
            return json(
              { code: "not_found", detail: "Comment pin not found" },
              404,
            );
          const current = threads.get(saved.pin.id)!;
          return json(
            {
              pin: current.pin,
              message: current.messages.find(
                ({ id }) => id === saved.message.id,
              ),
            },
            201,
          );
        }
        const linked = availableProjects.find(
          ({ id }) => id === body.linked_project_id,
        );
        if (error === "other-reference-conflict")
          return json(
            { code: "reference_conflict", detail: "Another conflict" },
            409,
          );
        if (body.linked_project_id && !linked)
          return json(
            {
              code: "reference_conflict",
              detail: "Linked project is unavailable",
            },
            409,
          );
        const saved: CommentThreadMessage = {
          ...message(`msg-${writes.length}`, body.text),
          author_id: identity.userId,
        };
        if (body.scene_view) saved.scene_view = body.scene_view;
        if (linked)
          saved.linked_project = { project_id: linked.id, name: linked.name };
        if (body.file_attachments) {
          saved.file_attachments = body.file_attachments.map((file, i) => ({
            filename: file.filename,
            library_asset_id: `saved-file-${i}`,
            library_file_id: "main",
            media_type: "application/pdf",
            size_bytes: 3,
            download_url: `/api/v1/library/saved-file-${i}/files/main/original`,
            thumbnail_url: null,
          }));
        }
        const pinId = destination.match(
          /\/comment-pins\/([^/]+)\/thread$/,
        )?.[1];
        const pin: CommentPin = pinId
          ? threads.get(pinId)!.pin
          : {
              id: submission.size ? `new-pin-${writes.length}` : "new-pin",
              position: body.position as CommentPin["position"],
              scene_object_id: body.scene_object_id ?? null,
              text: body.text,
              status: "not_in_progress",
            };
        const thread = threads.get(pin.id) ?? {
          pin,
          messages: [],
        };
        if (thread.pin.status === "done") {
          thread.pin = { ...thread.pin, status: "not_in_progress" };
        }
        if (body.annotation) {
          const { png_base64, ...metadata } = body.annotation;
          expect(png_base64.startsWith("data:")).toBe(false);
          const attachment = `${pinsUrl}/${pin.id}/thread/messages/${saved.id}/annotation`;
          saved.attachments = [
            {
              ...metadata,
              kind: "screenshot",
              image_url: attachment,
              thumbnail_url: `${attachment}?thumbnail=true`,
              library_asset_id: "annotation-asset",
            },
          ];
        }
        thread.messages.push(saved);
        threads.set(pin.id, thread);
        revision++;
        const result = { pin: thread.pin, message: saved };
        submission.set(body.client_message_id, { saved: result, precondition });
        if (error === "network") throw new TypeError("Network disconnected");
        if (error === "server") return json({ detail: "Bad gateway" }, 502);
        const receipt = json(result, 201);
        if (delayedReceipt) await delayedReceipt;
        return receipt;
      }
      throw Error(`Unexpected request: ${options.method} ${input}`);
    }),
  );
  rememberProjectRevision(projectId, revision);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const sessionId = crypto.randomUUID();
  function sessionFor(
    id: string,
    username = `${id}@example.test`,
    stamp = sessionId,
  ) {
    client.setQueryData(editorSessionQueryKey, {
      user_id: id,
      username,
      session_id: stamp,
    });
  }
  sessionFor(identity.userId);
  testClients.push(client);
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const view = () => (
    <ResourceScopeProvider projectId={projectId}>
      <EditorStoreProvider store={store}>
        <EditorActionsProvider actions={actions}>
          <QueryClientProvider client={client}>
            <ContextMenuProvider>
              <ViewportProvider>
                <Scene
                  observePins={observePins}
                  observeProject={observeProject}
                  capture={capture}
                  captureGate={captureGate}
                  capturedMarkerX={capturedMarkerX}
                  alwaysReframe={alwaysReframe}
                  captureMetadata={captureMetadata}
                  exposeFrameCapture={exposeFrameCapture}
                  poseX={poseX}
                />
              </ViewportProvider>
            </ContextMenuProvider>
          </QueryClientProvider>
        </EditorActionsProvider>
      </EditorStoreProvider>
    </ResourceScopeProvider>
  );
  const mounted = render(view());
  return {
    client,
    sessionId,
    sessionFor,
    holdDispatch() {
      const { promise, resolve } = Promise.withResolvers<void>();
      const cache = client.getMutationCache();
      cache.config.onMutate = () => promise;
      return async () => {
        delete cache.config.onMutate;
        await act(async () => resolve());
      };
    },
    deletes,
    reads,
    store,
    threads,
    writes,
    wireBodies,
    captureDeferredObjectSelection: actions.captureDeferredObjectSelection,
    moveCamera(x: number) {
      poseX = x;
      mounted.rerender(view());
    },
    sceneControl: screen.getByRole("button", { name: "Scene control" }),
    otherControl: screen.getByRole("button", { name: "Other control" }),
    cacheThread(id: string) {
      rememberProjectRevision(projectId, revision);
      client.setQueryData(projectKeys.commentThread(projectId, id), {
        status: 200,
        data: structuredClone(threads.get(id)),
        headers: new Headers({ ETag: `"${revision}"` }),
      });
    },
    holdThreadSnapshot(id: string) {
      const { promise, resolve } = Promise.withResolvers<void>();
      heldThreadSnapshots.set(id, promise);
      return async () => {
        heldThreadSnapshots.delete(id);
        await act(async () => resolve());
      };
    },
    holdReceipt() {
      const { promise, resolve } = Promise.withResolvers<void>();
      delayedReceipt = promise;
      return async () => {
        delayedReceipt = undefined;
        await act(async () => resolve());
      };
    },
    delayThread(id: string) {
      const { promise, resolve } = Promise.withResolvers<void>();
      delayedThreads.set(id, promise);
      return async () => {
        delayedThreads.delete(id);
        await act(async () => resolve());
      };
    },
    delayWrite() {
      const { promise, resolve } = Promise.withResolvers<void>();
      delayedWrite = promise;
      return async () => {
        delayedWrite = undefined;
        await act(async () => resolve());
      };
    },
    open(id: string) {
      act(() => actions.selectSceneTarget({ target: { kind: "comment", id } }));
    },
    openMobile(id: string) {
      act(() => actions.selectMobilePoint({ kind: "comment", id }));
    },
    closeAndReturnToSameSelection(mobile: boolean) {
      const state = store.getState();
      if (mobile) {
        const selected = state.mobilePointSelection!;
        actions.closeMobilePoint(selected);
        actions.selectMobilePoint(selected);
      } else {
        const selected = readDesktopCommentSelection(state)!;
        actions.closeDesktopComment(selected);
        actions.selectDesktopComment(selected);
      }
    },
    connectSceneReview() {
      act(() => actions.connectSceneReview(projectId, () => null));
    },
    reviewAndExit() {
      const selection = readDesktopCommentSelection(store.getState());
      if (selection?.kind !== "comment") throw Error("No selected comment");
      const intent = actions.beginSceneReview(projectId, "desktop", selection);
      if (!intent) throw Error("Scene review did not start");
      actions.endSceneReview(intent);
    },
    selectObject(id: string) {
      act(() => actions.selectObject({ id }));
    },
    receiptReads,
    groupRenderer,
    presentGroupFrame,
    changeGroupProposal() {
      act(() =>
        store.setState({
          pendingScenePreview: {
            etag: `"${revision}"`,
            presentation: { objects: [] },
            before: null,
            status: new Map(),
            rendered: false,
          },
        }),
      );
    },
    createGroup(nextPart = false) {
      act(() => {
        const path = ["group"];
        const sceneRevision = revision;
        store.setState((state) => ({
          sceneInteraction: { ...state.sceneInteraction, groupPath: path },
        }));
        if (!identity.mobile) actions.setActiveTool("comment");
        const placementCurrent = actions.captureGroupCommentPlacement(
          path,
          undefined,
          [],
          () => sceneRevision === getLatestObservedProjectRevision(projectId),
          groupRenderer.capturePresentedRenderer(),
        );
        expect(placementCurrent?.()).toBe(true);
        const draft = {
          kind: "surface" as const,
          placementCurrent,
          hit: {
            position: (nextPart ? [6, 7, 8] : [3, 4, 5]) as [
              number,
              number,
              number,
            ],
            normal: [0, 1, 0] as [number, number, number],
            sceneObjectId: nextPart ? "instance-b" : "instance-a",
          },
        };
        if (identity.mobile)
          actions.selectMobilePoint({
            ...draft,
            modelId: draft.hit.sceneObjectId,
          });
        else actions.selectDesktopComment(draft);
        if (!identity.mobile) actions.setActiveTool(null);
      });
    },
    get cameraRenderer() {
      return cameraRenderer;
    },
    presentCameraFrame,
    createCameraContact(nextPart = false) {
      act(() => {
        actions.setCameraMode("trajectory");
        actions.setPlaybackFrame({ elapsed: 2, pathPosition: 0.5 });
        actions.setActiveTool("comment", {
          commentPlacementModifier: "Control",
        });
        presentCameraFrame();
        const placementFrame = cameraRenderer.createCommentPlacementFrame();
        expect(placementFrame?.elapsedSeconds).toBe(2);
        const contact = actions.capturePausedCameraCommentContact(
          placementFrame,
          (frame) =>
            frame === placementFrame &&
            !!frame &&
            cameraRenderer.ownsCommentPlacementRenderer(frame),
        );
        expect(contact).toBeDefined();
        actions.selectDesktopComment(
          {
            kind: "surface",
            placementFrame,
            placementRevision: revision,
            hit: {
              position: [3, 4, 5],
              normal: [0, 1, 0],
              sceneObjectId: nextPart ? "instance-b" : "instance-a",
            },
          },
          { contact },
        );
        actions.setActiveTool(null);
      });
    },
    create(browserDraft?: string) {
      act(() => {
        if (identity.mobile) {
          actions.selectMobilePoint({
            kind: "surface",
            modelId: "instance-a",
            hit: { position: [3, 4, 5], normal: [0, 1, 0] },
          });
          return;
        }
        actions.setActiveTool("comment");
        actions.selectDesktopComment({
          kind: "surface",
          ...(browserDraft && { browserDraft: { id: browserDraft, text: "" } }),
          hit: {
            position: [3, 4, 5],
            normal: [0, 1, 0],
            sceneObjectId: "instance-a",
          },
        });
        // Match releasing the placement modifier after a completed click.
        actions.setActiveTool(null);
      });
    },
    createPreview({ foreignBefore = false } = {}) {
      const placement = "32862930-1ea7-4566-b611-c162675aa161";
      const presentation = () =>
        store.getState().pendingScenePreview!.presentation;
      function place() {
        actions.setActiveTool("comment");
        const preview = actions.readCommentPreviewHit(
          presentation(),
          placement,
        )!;
        expect(preview.surface.proposalId).toBe("shared-proposal");
        actions.selectDesktopComment({
          kind: "surface",
          hit: {
            position: [1, 2, 3],
            normal: [0, 0, 1],
            sceneObjectId: null,
            preview,
          },
        });
        actions.setActiveTool(null);
      }
      act(() => {
        const base = { objects: [], etag: `"${revision}"` };
        actions.connectSceneReviewAuthority(projectId, client);
        actions.connectSceneReview(projectId, () => base);
        actions.providePendingScenePreview(
          base,
          {
            scene_revision: revision,
            protected_object_ids: [],
            proposals: [
              ...(foreignBefore
                ? [
                    {
                      pin_id: pinB.id,
                      pin_ids: [pinB.id],
                      proposal_id: "different-proposal",
                      state: "draft" as const,
                      receipt: null,
                      revision: 1,
                      operations: [
                        {
                          op: "create_anchor" as const,
                          data: {
                            label: "Other proposal anchor",
                            surface_position: [0, 0, 0] as [
                              number,
                              number,
                              number,
                            ],
                          },
                        },
                      ],
                    },
                  ]
                : []),
              {
                pin_id: pinA.id,
                pin_ids: [pinA.id],
                proposal_id: "shared-proposal",
                state: "draft",
                receipt: null,
                revision: 3,
                operations: [
                  {
                    op: "create_model",
                    object_id: placement,
                    data: { name: "Preview cube", primitive: { type: "cube" } },
                  },
                ],
              },
            ],
          },
          new Map(),
          actions.getSceneReviewEditor(projectId)!,
        );
        if (foreignBefore) {
          const selection = { kind: "comment", id: pinB.id } as const;
          actions.selectDesktopComment(selection);
          actions.setPendingScenePreviewSide(selection, "before");
          expect(store.getState().pendingScenePreview?.before).toBe(selection);
        }
        actions.recordSceneReviewFrame(presentation());
        place();
      });
      return {
        clear: () => act(() => actions.clearPendingScenePreview()),
        invalidate: () =>
          act(() => actions.invalidateSceneReviewFrame(presentation())),
        suspendCapture: () =>
          act(() => actions.suspendPendingSceneFrameForCapture(presentation())),
        paint: () => act(() => actions.recordSceneReviewFrame(presentation())),
        place: () => act(place),
      };
    },
    readOnly() {
      identity.canEdit = false;
      mounted.rerender(view());
    },
    switchEditor(id: string) {
      sessionFor(id);
      identity.userId = id;
      mounted.rerender(view());
    },
    failDeletion(detail: string) {
      deleteError = detail;
    },
    failPinRefresh() {
      failPinRefresh = true;
    },
    setThreadReadFailure(id: string, value: boolean) {
      if (value) failedThreadReads.add(id);
      else failedThreadReads.delete(id);
    },
    announceRevision() {
      act(() => TestEventSource.current.revision(revision));
    },
    delayPinRefresh() {
      const { promise, resolve } = Promise.withResolvers<void>();
      delayedPinRefresh = promise;
      return async () => {
        delayedPinRefresh = undefined;
        await act(async () => resolve());
      };
    },
    fail(error: NonNullable<typeof nextError>) {
      nextError = error;
    },
    removeFirstReference() {
      availableProjects.splice(1, 1);
      for (const thread of threads.values()) {
        for (const entry of thread.messages) {
          if (entry.linked_project?.project_id === linkedProjects[1].id)
            delete entry.linked_project;
        }
      }
    },
    deletePin(id: string) {
      expect(threads.delete(id)).toBe(true);
      act(() => TestEventSource.current.revision(++revision));
    },
    replyFromAnotherEditor(id: string, text: string, announce = true) {
      const thread = threads.get(id)!;
      if (thread.pin.status === "done") {
        thread.pin = { ...thread.pin, status: "not_in_progress" };
      }
      thread.messages.push(message(`external-${revision}`, text));
      revision++;
      if (announce) act(() => TestEventSource.current.revision(revision));
    },
    updateWorkflow(
      id: string,
      status: CommentPin["status"],
      solution?: string,
    ) {
      const thread = threads.get(id)!;
      threads.set(id, {
        pin: { ...thread.pin, status },
        messages: solution
          ? [
              ...thread.messages,
              {
                ...message(`solution-${revision}`, solution),
                is_solution: true,
              },
            ]
          : thread.messages,
      });
      act(() => TestEventSource.current.revision(++revision));
    },
  };
}

const field = () =>
  screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: identity.mobile ? "Comment text" : "Comment message",
  });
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
  identity.mobile = false;
  identity.userId = "editor-id";
  vi.unstubAllGlobals();
});

const deleteComment = () =>
  screen.getByRole<HTMLButtonElement>("button", { name: "Delete comment" });
const closeComment = () =>
  screen.getByRole("button", { name: "Close comment" });
const commentFrame = () => screen.getByTestId("comment-frame").textContent;
const waiting = "Waiting for an agent.";

it("keeps a rejected draft and replays its reduced file set with exact bytes and reviewed ETag", async () => {
  const test = setup();
  test.open(pinA.id);
  await screen.findByText("Editor reply A");
  type("Files to review");
  fireEvent.change(screen.getByLabelText("Choose comment files"), {
    target: {
      files: [
        new File(["one"], "one.pdf", { type: "application/pdf" }),
        new File(["two"], "two.pdf", { type: "application/pdf" }),
      ],
    },
  });
  const remove = await screen.findByRole("button", { name: "Remove two.pdf" });
  expect(test.writes).toHaveLength(0);
  test.fail("too-large");
  fireEvent.click(send());
  await screen.findByText(/exceeds the attachment upload limit/i);
  expect(field().value).toBe("Files to review");
  expect(
    test.writes[0].body.file_attachments?.map((file) => file.filename),
  ).toEqual(["one.pdf", "two.pdf"]);
  fireEvent.click(remove);
  expect(screen.queryByRole("button", { name: "Remove two.pdf" })).toBeNull();
  test.fail("network");
  fireEvent.click(send());
  const retry = await screen.findByRole("button", {
    name: "Retry original comment",
  });
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Remove one.pdf" })
      .disabled,
  ).toBe(true);
  test.replyFromAnotherEditor(pinA.id, "Newer revision");
  await screen.findByText("Newer revision");
  fireEvent.click(retry);
  await waitFor(() => expect(field().value).toBe(""));
  expect(test.writes).toHaveLength(3);
  expect(test.writes[1].revision).toBe('"4"');
  expect(test.writes[2].revision).toBe(test.writes[1].revision);
  expect(test.wireBodies[2]).toBe(test.wireBodies[1]);
  expect(test.writes[1].body.client_message_id).not.toBe(
    test.writes[0].body.client_message_id,
  );
  expect(test.writes[1].body.file_attachments).toEqual([
    { filename: "one.pdf", content_base64: "b25l" },
  ]);
  expect(screen.queryByRole("list", { name: "Pending files" })).toBeNull();
  expect(
    test.threads
      .get(pinA.id)
      ?.messages.filter(({ text }) => text === "Files to review"),
  ).toHaveLength(1);
  expect(
    (
      await screen.findByRole("link", { name: "Download one.pdf" })
    ).hasAttribute("download"),
  ).toBe(true);
});

const replyFences = [
  "retained",
  "queued",
  "discarded",
  "editor changed",
  "editor returned",
  "session metadata changed",
] as const;
it.each(replyFences)(
  "keeps recovered reply content until an explicit, allowed action (%s)",
  checkRecoveredReply,
);

async function checkRecoveredReply(fence: (typeof replyFences)[number]) {
  const test = setup({ capture: true });
  const identityFence =
    fence === "editor changed" || fence === "editor returned";
  const sessionFence = identityFence || fence === "session metadata changed";
  if (!sessionFence) test.connectSceneReview();
  const restoreScreenshot = mockScreenshot();
  try {
    test.open(pinA.id);
    await screen.findByText("Editor reply A");
    type("An annotated reply for pin A");
    fireEvent.change(screen.getByLabelText("Choose comment files"), {
      target: {
        files: [new File(["one"], "original.pdf", { type: "application/pdf" })],
      },
    });
    await screen.findByRole("button", { name: "Remove original.pdf" });
    startScreenshot();
    const canvas = await screen.findByLabelText("Annotation canvas");
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(
      new DOMRect(10, 20, 500, 300),
    );
    canvas.setPointerCapture = vi.fn();
    const stroke = {
      isPrimary: true,
      button: 0,
      pointerId: 1,
      clientX: 260,
      clientY: 95,
    };
    fireEvent.pointerDown(canvas, stroke);
    fireEvent.pointerUp(canvas, stroke);
    test.fail("unsent");
    fireEvent.click(send());
    await screen.findByRole("button", { name: "Retry original comment" });
    expect(test.writes[0].body.annotation?.png_base64).toBe("AAAA");
    expect(test.writes[0].body.file_attachments).toEqual([
      { filename: "original.pdf", content_base64: "b25l" },
    ]);

    test.open(pinB.id);
    await screen.findByText("Editor reply B");
    type("Unrelated pin B draft");
    test.replyFromAnotherEditor(pinB.id, "B advanced the revision");
    await screen.findByText("B advanced the revision");
    fireEvent.click(
      screen.getByRole("button", { name: "Retry original comment" }),
    );
    await screen.findByText(/Close this comment, then reopen the original/);
    expect(field().value).toBe("Unrelated pin B draft");
    expect(
      screen.queryByRole("button", { name: "Send recovered reply" }),
    ).toBeNull();
    expect(test.writes).toHaveLength(2);
    expect(test.writes[1]).toEqual(test.writes[0]);
    expect(test.wireBodies[1]).toBe(test.wireBodies[0]);

    fireEvent.click(closeComment());
    fireEvent.click(
      await screen.findByRole("button", { name: "Reopen original comment" }),
    );
    await screen.findByText("Editor reply A");
    function expectRecoveredContent() {
      expect(
        screen
          .getByRole("img", { name: "Recovered annotated screenshot" })
          .getAttribute("src"),
      ).toBe("data:image/png;base64,AAAA");
      expect(
        screen.getByRole("list", { name: "Recovered files" }).textContent,
      ).toBe("original.pdf");
      expect(screen.getByText("An annotated reply for pin A")).toBeTruthy();
    }
    expectRecoveredContent();
    expect(test.writes).toHaveLength(2);
    const confirm = () =>
      screen.getByRole("button", { name: "Send recovered reply" });
    const retained = confirm();
    const cache = test.client.getMutationCache();
    const before = cache.getAll().length;
    const queued = fence === "queued" || sessionFence;
    if (sessionFence) {
      const release = test.holdDispatch();
      fireEvent.click(retained);
      await waitFor(() => expect(cache.getAll().slice(before)).toHaveLength(1));
      expect(test.writes).toHaveLength(2);
      const originalSession = test.client.getQueryData(editorSessionQueryKey);
      act(() => {
        // Change only the authoritative cache; don't rely on React committing
        // new auth props, a scene preview, or a different renderer.
        if (identityFence) {
          test.sessionFor("other-editor");
          if (fence === "editor returned")
            test.client.setQueryData(editorSessionQueryKey, originalSession);
        } else {
          test.sessionFor("editor-id", "updated@example.test");
        }
      });
      await release();
    } else {
      act(() => {
        if (fence === "discarded") {
          fireEvent.click(
            screen.getByRole("button", { name: "Discard recovered reply" }),
          );
          fireEvent.click(retained);
        } else {
          if (queued) fireEvent.click(retained);
          test.reviewAndExit();
          if (fence === "retained") fireEvent.click(retained);
        }
      });
    }
    await act(async () => {});
    expect(test.writes).toHaveLength(2);
    const retired = cache.getAll().slice(before);
    if (queued) {
      expect(retired).toHaveLength(1);
      expect(retired[0].state.error).toBeInstanceOf(
        sessionFence ? CommentDispatchBlockedError : SceneWriteRetiredError,
      );
    } else {
      expect(retired).toHaveLength(0);
    }

    fireEvent.click(closeComment());
    if (fence === "discarded" || identityFence) {
      if (fence === "editor changed") test.switchEditor("other-editor");
      test.open(pinA.id);
      await screen.findByText("Editor reply A");
      expect(
        screen.queryByRole("region", { name: "Recovered reply" }),
      ).toBeNull();
      expect(field().value).toBe("");
      if (identityFence) {
        type("A fresh reply from the current editor");
        fireEvent.click(send());
        await screen.findByText("A fresh reply from the current editor");
        expect(test.writes).toHaveLength(3);
      }
      return;
    }
    fireEvent.click(
      screen.getByRole("button", { name: "Reopen original comment" }),
    );
    await screen.findByText("Editor reply A");
    expectRecoveredContent();
    expect(test.writes).toHaveLength(2);
    const allowed = confirm();
    expect(allowed).not.toBe(retained);
    if (fence === "queued") test.fail("network");
    fireEvent.click(allowed);
    fireEvent.click(allowed);
    if (fence === "queued") {
      const retry = await screen.findByRole("button", {
        name: "Retry original comment",
      });
      expect(test.writes).toHaveLength(3);
      fireEvent.click(retry);
      await waitFor(() => expect(test.writes).toHaveLength(4));
      expect(test.writes[3]).toEqual(test.writes[2]);
      expect(test.wireBodies[3]).toBe(test.wireBodies[2]);
    }
    await screen.findByRole("link", { name: "Download original.pdf" });
    expect(
      screen.queryByRole("region", { name: "Recovered reply" }),
    ).toBeNull();
    expect(test.writes).toHaveLength(fence === "queued" ? 4 : 3);
    const expected = test.writes[0];
    const confirmed = test.writes[2];
    expect(expected.sessionId).toBeUndefined();
    expect(confirmed.url).toBe(`${expected.url}/reviewed-send`);
    expect(confirmed.sessionId).toBe(test.sessionId);
    expect(confirmed.revision).toBe('"5"');
    expect(confirmed.body.client_message_id).not.toBe(
      expected.body.client_message_id,
    );
    expect({
      ...confirmed.body,
      client_message_id: expected.body.client_message_id,
    }).toEqual(expected.body);
    expect(
      test.threads
        .get(pinA.id)
        ?.messages.filter(({ text }) => text === expected.body.text),
    ).toHaveLength(1);
    expect(
      test.threads
        .get(pinB.id)
        ?.messages.some(({ text }) => text === expected.body.text),
    ).toBe(false);
  } finally {
    restoreScreenshot();
  }
}

it("keeps a recovered reply after a missing or rejected binding without an automatic resend", async () => {
  const test = setup({ observeProject: true });
  test.open(pinA.id);
  await screen.findByText("Editor reply A");
  type("Keep this recovered reply");
  fireEvent.change(screen.getByLabelText("Choose comment files"), {
    target: {
      files: [new File(["one"], "original.pdf", { type: "application/pdf" })],
    },
  });
  await screen.findByRole("button", { name: "Remove original.pdf" });
  test.fail("unsent");
  fireEvent.click(send());
  const retry = await screen.findByRole("button", {
    name: "Retry original comment",
  });
  test.replyFromAnotherEditor(pinB.id, "New revision");
  fireEvent.click(retry);
  await screen.findByRole("region", { name: "Recovered reply" });
  const review = () => screen.getByRole("region", { name: "Recovered reply" });
  const confirm = () =>
    within(review()).getByRole("button", { name: "Send recovered reply" });
  act(() => test.sessionFor(identity.userId, undefined, ""));
  fireEvent.click(confirm());
  await screen.findByText(/Could not verify the editor session/);
  expect(test.writes).toHaveLength(2);

  act(() => test.sessionFor(identity.userId));
  test.fail("session-unverified");
  fireEvent.click(confirm());
  await waitFor(() => expect(test.writes).toHaveLength(3));
  await screen.findByText(/Could not verify the editor session/);
  expect(test.writes[2].sessionId).toBe(test.sessionId);
  expect(within(review()).getByText("Keep this recovered reply")).toBeTruthy();
  expect(
    within(review()).getByRole("list", { name: "Recovered files" }).textContent,
  ).toBe("original.pdf");
  expect(
    screen.queryByRole("button", { name: "Retry original comment" }),
  ).toBeNull();
  expect(test.threads.get(pinA.id)?.messages).toHaveLength(2);
});

it.each(["exact retry", "reviewed resend"] as const)(
  "repairs the original draft after a definitive link rejection on %s",
  async (path) => {
    const screenshot = path === "reviewed resend";
    if (screenshot) onTestFinished(mockScreenshot());
    const test = setup({ observeProject: true, capture: screenshot });
    test.open(pinA.id);
    await screen.findByText("Editor reply A");
    type("Keep this text and PDF");
    fireEvent.change(screen.getByLabelText("Choose comment files"), {
      target: {
        files: [
          new File(["original bytes"], "original.pdf", {
            type: "application/pdf",
          }),
        ],
      },
    });
    await screen.findByRole("button", { name: "Remove original.pdf" });
    chooseAttachment("Link another project");
    fireEvent.click(
      await screen.findByRole("button", { name: "Reference one" }),
    );
    if (screenshot) {
      startScreenshot();
      await screen.findByLabelText("Annotation canvas");
    }
    test.fail("unsent");
    fireEvent.click(send());
    const retry = () =>
      screen.getByRole("button", { name: "Retry original comment" });
    await screen.findByRole("button", { name: "Retry original comment" });
    if (path === "reviewed resend") {
      test.replyFromAnotherEditor(pinB.id, "New revision");
      fireEvent.click(retry());
      await screen.findByRole("button", { name: "Send recovered reply" });
    }
    fireEvent.click(closeComment());
    test.open(pinA.id);
    await screen.findByText("Editor reply A");
    type("A newer draft in the same composer");
    test.removeFirstReference();
    if (path === "exact retry") {
      test.fail("other-reference-conflict");
      const currentRetry = retry();
      fireEvent.click(currentRetry);
      await waitFor(() => expect(retry()).not.toBe(currentRetry));
      expect(
        screen.queryByRole("button", { name: "Edit recovered reply" }),
      ).toBeNull();
      expect(test.wireBodies[1]).toBe(test.wireBodies[0]);
      fireEvent.click(retry());
      await waitFor(() => expect(test.wireBodies[2]).toBe(test.wireBodies[0]));
    } else {
      fireEvent.click(
        screen.getByRole("button", { name: "Send recovered reply" }),
      );
    }
    await screen.findByRole("button", { name: "Edit recovered reply" });
    expect(test.writes).toHaveLength(3);
    expect(test.threads.get(pinA.id)?.messages).toHaveLength(2);
    expect(field().value).toBe("A newer draft in the same composer");
    test.open(pinB.id);
    expect(
      screen.queryByRole("button", { name: "Edit recovered reply" }),
    ).toBeNull();
    fireEvent.click(closeComment());
    fireEvent.click(
      screen.getByRole("button", { name: "Reopen original comment" }),
    );
    await screen.findByText("Editor reply A");
    type("Keep this newer text too");
    fireEvent.click(
      screen.getByRole("button", { name: "Edit recovered reply" }),
    );
    const repair = screen.getByRole("dialog", { name: "Edit recovered reply" });
    expect(within(repair).getByRole<HTMLTextAreaElement>("textbox").value).toBe(
      "Keep this text and PDF",
    );
    expect(within(repair).getByText("original.pdf")).toBeTruthy();
    expect(
      Boolean(
        within(repair).queryByRole("img", {
          name: "Recovered annotated screenshot",
        }),
      ),
    ).toBe(screenshot);
    expect(within(repair).queryByText("Reference one")).toBeNull();
    const repairSend = within(repair).getByRole<HTMLButtonElement>("button", {
      name: "Send comment",
    });
    expect(repairSend.disabled).toBe(true);
    if (path === "exact retry") {
      fireEvent.click(
        within(repair).getByRole("button", { name: "Remove project link" }),
      );
    } else {
      fireEvent.click(
        within(repair).getByRole("button", { name: "Replace project link" }),
      );
      fireEvent.click(
        await screen.findByRole("button", { name: "Reference two" }),
      );
    }
    expect(test.writes).toHaveLength(3);
    act(() => test.sessionFor(identity.userId, undefined, ""));
    fireEvent.click(repairSend);
    await within(repair).findByText(/Could not verify the editor session/);
    expect(test.writes).toHaveLength(3);
    act(() => test.sessionFor(identity.userId));
    fireEvent.click(repairSend);
    await screen.findByRole("link", { name: "Download original.pdf" });
    expect(field().value).toBe("Keep this newer text too");
    expect(test.writes).toHaveLength(4);
    const [original, , rejected, fresh] = test.writes;
    expect(fresh).toEqual({
      url: original.url,
      revision: path === "exact retry" ? '"4"' : '"5"',
      sessionId: test.sessionId,
      body: {
        ...original.body,
        client_message_id: expect.any(String),
        linked_project_id:
          path === "exact retry" ? undefined : linkedProjects[2].id,
      },
    });
    expect(fresh.body.client_message_id).not.toBe(
      original.body.client_message_id,
    );
    expect(fresh.body.client_message_id).not.toBe(
      rejected.body.client_message_id,
    );
    expect(test.threads.get(pinA.id)?.messages.map(({ text }) => text)).toEqual(
      [pinA.text, "Editor reply A", "Keep this text and PDF"],
    );
  },
);

it.each([
  { mobile: false, initial: true, reviewed: false },
  { mobile: false, initial: true, reviewed: true },
  { mobile: true, initial: true, reviewed: false },
  { mobile: true, initial: true, reviewed: true },
  { mobile: false, initial: false, reviewed: false },
  { mobile: true, initial: false, reviewed: false },
])(
  "preserves the independent ordinary draft on repair: %j",
  async ({ mobile, initial, reviewed }) => {
    identity.mobile = mobile;
    const test = setup({ observeProject: true });
    const open = () => {
      if (initial) test.create();
      else if (mobile) test.openMobile(pinA.id);
      else test.open(pinA.id);
    };
    const close = () =>
      fireEvent.click(
        screen.getByRole("button", {
          name: mobile ? /^Close$/ : /^Close comment$/,
        }),
      );
    const label = initial ? "comment draft" : "reply";
    const edit = { name: `Edit recovered ${label}` };
    const attach = async (filename: string) => {
      fireEvent.change(screen.getByLabelText("Choose comment files"), {
        target: {
          files: [new File([filename], filename, { type: "application/pdf" })],
        },
      });
      await screen.findByRole("button", { name: `Remove ${filename}` });
    };
    open();
    if (!initial) await screen.findByText("Editor reply A");
    type("Identical ordinary text");
    // The reviewed resend path needs an immutable file request. The reply
    // regression intentionally has no files so value comparison falsely matches.
    if (reviewed) await attach("original.pdf");
    chooseAttachment("Link another project");
    fireEvent.click(
      await screen.findByRole("button", { name: "Reference one" }),
    );
    test.fail("unsent");
    fireEvent.click(send());
    const retry = { name: "Retry original comment" };
    await screen.findByRole("button", retry);
    if (!reviewed) test.removeFirstReference();
    else test.replyFromAnotherEditor(pinB.id, "New revision");
    fireEvent.click(screen.getByRole("button", retry));
    if (reviewed)
      await screen.findByRole("button", { name: "Send recovered comment" });
    else await screen.findByRole("button", edit);
    if (initial && !reviewed) {
      close();
      fireEvent.click(
        screen.getByRole("button", { name: "Reopen original draft" }),
      );
    }
    // Change away and back to the same wire text. The ordinary draft is not
    // the rejected draft anymore, even with the same link and equal text.
    const ordinary =
      mobile || initial
        ? " Identical ordinary text "
        : "Identical ordinary text";
    type("A newer draft");
    type(ordinary);
    if (reviewed) {
      test.removeFirstReference();
      fireEvent.click(
        screen.getByRole("button", { name: "Send recovered comment" }),
      );
    }
    fireEvent.click(await screen.findByRole("button", edit));
    const dialog = () => within(screen.getByRole("dialog", edit));
    fireEvent.click(dialog().getByRole("button", { name: "Close dialog" }));
    expect(field().value).toBe(ordinary);
    const before = test.writes.length;
    const ordinaryInput = field();
    fireEvent.click(screen.getByRole("button", edit));
    fireEvent.change(dialog().getByRole("textbox"), {
      target: { value: "Repaired only" },
    });
    fireEvent.click(
      dialog().getByRole("button", { name: "Remove project link" }),
    );
    expect(test.writes).toHaveLength(before);
    const release = test.holdReceipt();
    fireEvent.click(dialog().getByRole("button", { name: "Send comment" }));
    await waitFor(() => expect(test.writes).toHaveLength(before + 1));
    if (mobile && initial)
      fireEvent.change(ordinaryInput, {
        target: { value: " A newer edit while repair is pending " },
      });
    await release();
    await waitFor(() => expect(screen.queryByRole("dialog", edit)).toBeNull());
    const id = initial ? "new-pin" : pinA.id;
    const reply = test.threads.get(id)?.messages.at(-1);
    expect(reply?.text).toBe("Repaired only");
    expect(reply?.linked_project).toBeUndefined();
    expect(reply?.file_attachments?.[0]?.filename).toBe(
      reviewed ? "original.pdf" : undefined,
    );
    const newer =
      mobile && initial ? " A newer edit while repair is pending " : ordinary;
    expect(field().value).toBe(newer);
    expect(test.writes).toHaveLength(before + 1);
    if (!initial || reviewed) {
      const pending = screen.getByRole("group", {
        name: "Pending project link",
      });
      expect(within(pending).getByText("Unavailable project")).toBeTruthy();
      fireEvent.click(
        within(pending).getByRole("button", { name: "Remove project link" }),
      );
    }
    if (initial) {
      expect(
        screen.getByText("Your unsent draft is now a reply to this pin."),
      ).toBeTruthy();
    }
    if (reviewed) {
      expect(
        screen.getByRole("button", { name: "Remove original.pdf" }),
      ).toBeTruthy();
    }
    await waitFor(() => expect(send().disabled).toBe(false));
    fireEvent.click(send());
    await waitFor(() => expect(field().value).toBe(""));
    expect(test.writes.at(-1)).toMatchObject({
      url: `${pinsUrl}/${id}/thread`,
      body: {
        text: newer.trim(),
        ...(reviewed && {
          file_attachments: test.writes[0].body.file_attachments,
        }),
      },
    });
    expect(test.writes).toHaveLength(before + 2);
  },
);

it.each([false, true])(
  "keeps an edited placement unsent until the next explicit Send (mobile=%s)",
  async (mobile) => {
    identity.mobile = mobile;
    const test = setup({ observeProject: true });
    test.create();
    type("Unsent placement");
    chooseAttachment("Link another project");
    fireEvent.click(
      await screen.findByRole("button", { name: "Reference two" }),
    );
    const release = test.holdDispatch();
    act(() => {
      const picker = screen.getByLabelText("Choose comment files");
      fireEvent.click(send());
      expect((picker as HTMLInputElement).disabled).toBe(false);
      fireEvent.change(picker, {
        target: {
          files: [
            new File(["new bytes"], "newer.pdf", { type: "application/pdf" }),
          ],
        },
      });
    });
    await screen.findByRole("button", { name: "Remove newer.pdf" });
    await release();
    expect(test.writes).toHaveLength(0);
    expect(test.threads.has("new-pin")).toBe(false);
    expect(field().value).toBe("Unsent placement");
    expect(
      screen.getByRole("button", { name: "Remove newer.pdf" }),
    ).toBeTruthy();
    expect(
      within(
        screen.getByRole("group", { name: "Pending project link" }),
      ).getByText("Reference two"),
    ).toBeTruthy();
    await waitFor(() => expect(send().disabled).toBe(false));
    fireEvent.click(send());
    await waitFor(() =>
      expect(test.threads.get("new-pin")?.messages).toHaveLength(1),
    );
    expect(test.writes).toHaveLength(1);
    expect(test.writes[0]).toMatchObject({
      url: `${pinsUrl}/thread`,
      body: {
        text: "Unsent placement",
        position: [3, 4, 5],
        scene_object_id: "instance-a",
        file_attachments: [{ filename: "newer.pdf" }],
        linked_project_id: linkedProjects[2].id,
      },
    });
  },
);

it("keeps exact receipt recovery when the original linked reply committed before losing its response", async () => {
  const test = setup({ observeProject: true });
  test.open(pinA.id);
  await screen.findByText("Editor reply A");
  type("Already committed");
  chooseAttachment("Link another project");
  fireEvent.click(await screen.findByRole("button", { name: "Reference one" }));
  test.fail("network");
  fireEvent.click(send());
  const retryName = { name: "Retry original comment" };
  await screen.findByRole("button", retryName);
  fireEvent.click(closeComment());
  test.removeFirstReference();
  test.open(pinA.id);
  fireEvent.click(screen.getByRole("button", retryName));
  await waitFor(() =>
    expect(screen.queryByRole("button", retryName)).toBeNull(),
  );
  expect(screen.queryByRole("region", { name: "Recovered reply" })).toBeNull();
  expect(test.wireBodies).toEqual([test.wireBodies[0], test.wireBodies[0]]);
  const replies = test.threads
    .get(pinA.id)
    ?.messages.filter(({ text }) => text === "Already committed");
  expect(replies).toHaveLength(1);
  expect(replies?.[0].linked_project).toBeUndefined();
});

function mockScreenshot() {
  const noop = () => undefined;
  const context = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockImplementation(function (this: HTMLCanvasElement) {
      return {
        canvas: this,
        clearRect: noop,
        drawImage: noop,
        save: noop,
        restore: noop,
        setTransform: noop,
        beginPath: noop,
        arc: noop,
        fill: noop,
        moveTo: noop,
        lineTo: noop,
      } as unknown as CanvasRenderingContext2D;
    });
  const png = vi
    .spyOn(HTMLCanvasElement.prototype, "toDataURL")
    .mockReturnValue("data:image/png;base64,AAAA");
  return () => {
    png.mockRestore();
    context.mockRestore();
  };
}

it.each([
  { mobile: false, screenshot: true, heldFence: false },
  { mobile: true, screenshot: true, heldFence: false },
  { mobile: false, screenshot: false, heldFence: false },
  { mobile: false, screenshot: false, heldFence: true },
])(
  "reopens an initial draft for explicit recovery ($mobile, screenshot=$screenshot, held=$heldFence)",
  async ({ mobile, screenshot, heldFence }) => {
    identity.mobile = mobile;
    const test = setup({
      capture: screenshot,
      captureMetadata: true,
      observeProject: true,
    });
    const restoreScreenshot = mockScreenshot();
    const text = "Original first comment";
    const input = () =>
      screen.getByRole<HTMLTextAreaElement>("textbox", {
        name: mobile ? "Comment text" : "Comment message",
      });
    const close = () =>
      screen.getByRole("button", {
        name: mobile ? "Close" : "Close comment",
      });
    const review = () =>
      screen.getByRole("region", { name: "Recovered comment draft" });
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL30AAAAASUVORK5CYII=";
    const pdf = "%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n";
    try {
      test.create();
      fireEvent.change(input(), { target: { value: text } });
      fireEvent.change(screen.getByLabelText("Choose comment files"), {
        target: {
          files: [
            new File(
              [Uint8Array.from(atob(png), (byte) => byte.charCodeAt(0))],
              "reference.png",
              { type: "image/png" },
            ),
            new File([pdf], "plan.pdf", { type: "application/pdf" }),
          ],
        },
      });
      await screen.findByRole("button", { name: "Remove plan.pdf" });
      if (screenshot) {
        startScreenshot();
        await screen.findByLabelText("Annotation canvas");
      }
      test.fail("unsent");
      fireEvent.click(send());
      await screen.findByRole("button", { name: "Retry original comment" });
      // Cancel drawing before dismissing the composer if it has a frozen view.
      if (screenshot && mobile) fireEvent.keyDown(input(), { key: "Escape" });
      fireEvent.click(close());
      expect(screen.queryByRole("textbox")).toBeNull();
      test.replyFromAnotherEditor(pinB.id, "A normal intervening edit");
      if (mobile) {
        // Closing the native contact retires its placement even without a
        // held After. The original annotation/files are data, not a hit.
        expect(
          screen.queryByRole("button", { name: "Retry original comment" }),
        ).toBeNull();
        fireEvent.click(
          screen.getByRole("button", { name: "Check original save" }),
        );
        await screen.findByText(/No saved comment was found/);
        expect(test.receiptReads).toEqual([
          `${pinsUrl}/thread-receipts/${test.writes[0].body.client_message_id}`,
        ]);
        fireEvent.click(
          screen.getByRole("button", { name: "Continue with a new comment" }),
        );
        expect(await screen.findByText(text)).toBeTruthy();
        for (const filename of [
          "reference.png",
          "plan.pdf",
          "comment-screenshot.png",
        ])
          expect(
            screen.getByRole("link", { name: `Download original ${filename}` }),
          ).toBeTruthy();
        expect(test.writes).toHaveLength(1);
        return;
      }
      fireEvent.click(
        screen.getByRole("button", { name: "Retry original comment" }),
      );
      const reopen = await screen.findByRole("button", {
        name: "Reopen original draft",
      });
      expect(test.writes).toHaveLength(2);
      expect(test.wireBodies[1]).toBe(test.wireBodies[0]);
      expect(test.writes[1].revision).toBe(test.writes[0].revision);
      expect(
        [...test.threads.values()].map(({ pin }) => pin.text),
      ).not.toContain(text);

      // A newer selection at the same point is still a different draft.
      test.moveCamera(3);
      test.create();
      fireEvent.change(input(), { target: { value: "A newer draft" } });
      expect(within(review()).getByText(text)).toBeTruthy();
      expect(input().value).toBe("A newer draft");
      expect(
        screen.queryByRole("button", { name: "Send recovered comment" }),
      ).toBeNull();
      fireEvent.click(close());
      expect(reopen.isConnected).toBe(false);
      if (heldFence)
        act(() =>
          test.store.setState((state) => ({
            heldCommentAfter: { objects: [] },
            commentSurfaceEpoch: state.commentSurfaceEpoch + 1,
          })),
        );
      fireEvent.click(
        screen.getByRole("button", { name: "Reopen original draft" }),
      );
      const confirm = screen.getByRole("button", {
        name: "Send recovered comment",
      });
      expect(input().value).toBe("");
      expect(within(review()).getByText(text)).toBeTruthy();
      expect(
        within(review())
          .getAllByRole("listitem")
          .map((item) => item.textContent),
      ).toEqual(["reference.png", "plan.pdf"]);
      if (screenshot)
        expect(
          within(review())
            .getByRole("img", { name: "Recovered annotated screenshot" })
            .getAttribute("src"),
        ).toBe("data:image/png;base64,AAAA");
      expect(test.writes).toHaveLength(2);
      if (heldFence) {
        fireEvent.click(confirm);
        act(() => test.store.setState({ heldCommentAfter: null }));
        fireEvent.click(confirm);
        await within(review()).findByText(text);
        expect(test.writes).toHaveLength(2);
        expect(test.threads.get("new-pin")).toBeUndefined();
        expect(input().value).toBe("");
        return;
      }
      fireEvent.click(confirm);
      await waitFor(() =>
        expect(test.threads.get("new-pin")?.pin.text).toBe(text),
      );
      expect(test.writes).toHaveLength(3);
      const [original, , confirmed] = test.writes;
      expect(original.sessionId).toBeUndefined();
      expect(confirmed.url).toBe(`${pinsUrl}/thread/reviewed-send`);
      expect(confirmed.sessionId).toBe(test.sessionId);
      expect(confirmed.revision).toBe('"5"');
      expect(confirmed.body.client_message_id).not.toBe(
        original.body.client_message_id,
      );
      expect(original.body.position).toEqual([3, 4, 5]);
      expect(original.body.scene_object_id).toBe("instance-a");
      expect(original.body.file_attachments).toEqual([
        { filename: "reference.png", content_base64: png },
        { filename: "plan.pdf", content_base64: btoa(pdf) },
      ]);
      expect(
        screenshot
          ? original.body.annotation?.view_matrix
          : original.body.scene_view?.view_matrix,
      ).toHaveLength(16);
      expect({
        ...confirmed.body,
        client_message_id: original.body.client_message_id,
      }).toEqual(original.body);
      await waitFor(() =>
        expect(
          screen.queryByRole("region", { name: "Recovered comment draft" }),
        ).toBeNull(),
      );
    } finally {
      restoreScreenshot();
    }
  },
);

it("counts the complete UTF-8 envelope, rejects oversize without a POST, and resets files on selection change", async () => {
  const test = setup();
  test.open(pinA.id);
  await screen.findByText("Editor reply A");
  const file = new File([new Uint8Array(2_999_250)], "large.pdf", {
    type: "application/pdf",
  });
  fireEvent.change(screen.getByLabelText("Choose comment files"), {
    target: { files: [file] },
  });
  await screen.findByRole("button", { name: "Remove large.pdf" });
  type("界".repeat(500));
  fireEvent.click(send());
  await screen.findByText(/exceeds the attachment upload limit/i);
  expect(test.writes).toHaveLength(0);
  expect(field().value).toBe("界".repeat(500));
  expect(screen.getByRole("button", { name: "Remove large.pdf" })).toBeTruthy();
  test.open(pinB.id);
  await screen.findByText("Editor reply B");
  expect(field().value).toBe("");
  expect(screen.queryByRole("list", { name: "Pending files" })).toBeNull();
});

it.each([false, true])(
  "keeps the projected raised marker framed through the receipt and held refetch (switch thread=%s)",
  async (switchThread) => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        return this.tagName === "ASIDE"
          ? new DOMRect(12, 12, 350, 560)
          : new DOMRect();
      },
    );
    try {
      const test = setup({ observePins: true });
      test.open(pinA.id);
      await screen.findByText("Editor reply A");
      await screen.findByText("Scene marker pin-a");
      const projected = () =>
        Number(screen.getByTestId("projected-preview-x").textContent);
      expect(projected()).toBeCloseTo(581);
      const releaseReceipt = test.holdReceipt();
      const releaseRefresh = test.delayPinRefresh();
      fireEvent.click(screen.getByRole("button", { name: "Raise pin A" }));
      await waitFor(() => expect(test.threads.has(pinA.id)).toBe(false));
      expect(projected()).toBeCloseTo(581);
      expect(commentFrame()).toBe(pinA.position.join(","));
      // The conversion receipt evicts the pin before its separately held list
      // refresh is released. Keep the camera correction during that whole gap.
      await releaseReceipt();
      await waitFor(() =>
        expect(screen.queryByText("Scene marker pin-a")).toBeNull(),
      );
      expect(
        screen.getByRole("complementary", { name: "Comment thread" }),
      ).toBeTruthy();
      expect(commentFrame()).toBe(pinA.position.join(","));
      expect(projected()).toBeCloseTo(581);
      if (switchThread) {
        test.open(pinB.id);
        await screen.findByText("Editor reply B");
        expect(commentFrame()).toBe(pinB.position.join(","));
      }
      await releaseRefresh();
      await waitFor(() => expect(test.client.isMutating()).toBe(0));
      if (switchThread) {
        expect(commentFrame()).toBe(pinB.position.join(","));
        expect(screen.getByText("Editor reply B")).toBeTruthy();
      } else {
        expect(screen.queryByRole("complementary")).toBeNull();
        expect(commentFrame()).toBe("");
        expect(projected()).not.toBeCloseTo(581);
      }
    } finally {
      vi.restoreAllMocks();
    }
  },
);

it("shows the saved first note and one waiting line while its first GET is still held", async () => {
  const test = setup({ observePins: true });
  await screen.findByText("Scene marker pin-a");
  const releasePins = test.delayPinRefresh();
  const releaseThread = test.delayThread("new-pin");
  test.create();
  type("First note");
  expect(screen.queryByText(waiting)).toBeNull();
  fireEvent.click(send());
  try {
    await screen.findByText(waiting);
    expect(
      screen.getAllByRole("listitem").map((row) => row.textContent),
    ).toEqual(["First note", waiting]);
    expect(
      test.threads.get("new-pin")?.messages.map(({ text }) => text),
    ).toEqual(["First note"]);
    expect(test.reads).toContain(`${pinsUrl}/new-pin/thread`);
  } finally {
    await releasePins();
    await releaseThread();
  }
  fireEvent.click(closeComment());
  test.client.removeQueries({
    queryKey: projectKeys.commentThread(projectId, "new-pin"),
    exact: true,
  });
  test.open("new-pin");
  await screen.findByText(waiting);
  expect(screen.getAllByText(waiting)).toHaveLength(1);
});

it("shows a confirmed follow-up before refetch, and ignores a GET started when the panel opened on a solved thread", async () => {
  const test = setup();
  test.updateWorkflow(pinA.id, "done", "Existing solution");
  test.cacheThread(pinA.id);
  const stale = test.holdThreadSnapshot(pinA.id);
  const fresh = test.delayThread(pinA.id);
  test.open(pinA.id);
  expect(screen.getByText("Existing solution")).toBeTruthy();
  expect(screen.queryByText(waiting)).toBeNull();
  type("Confirmed follow-up");
  fireEvent.click(send());
  try {
    await screen.findByText(waiting);
    expect(field().value).toBe("");
    await stale();
    expect(
      screen
        .getAllByRole("listitem")
        .slice(-3)
        .map((row) => row.textContent),
    ).toEqual(["SolutionExisting solution", "Confirmed follow-up", waiting]);
    expect(test.reads).not.toContain(`${pinsUrl}/${pinB.id}/thread`);
  } finally {
    await stale();
    await fresh();
  }
  expect(screen.getAllByText("Confirmed follow-up")).toHaveLength(1);
  expect(screen.getAllByText(waiting)).toHaveLength(1);
});

it("keeps a completed thread unchanged after a rejected send", async () => {
  const test = setup();
  test.updateWorkflow(pinA.id, "done", "Existing solution");
  test.open(pinA.id);
  await screen.findByText("Existing solution");
  type("Rejected follow-up");
  test.fail("missing");
  fireEvent.click(send());
  await screen.findByText(/comment was not saved/i);
  expect(field().value).toBe("Rejected follow-up");
  expect(screen.queryByText(waiting)).toBeNull();
  expect(test.threads.get(pinA.id)!.messages).toHaveLength(3);
});

it("uses the same receipt and shows one waiting line when a first send's response is lost", async () => {
  const test = setup();
  test.create();
  type("Committed note");
  test.fail("network");
  fireEvent.click(send());
  await screen.findByRole("alert");
  expect(screen.queryByText(waiting)).toBeNull();
  const release = test.delayThread("new-pin");
  fireEvent.click(send());
  try {
    await screen.findByText(waiting);
    expect(
      screen.getAllByRole("listitem").map((row) => row.textContent),
    ).toEqual(["Committed note", waiting]);
    expect(test.writes[1].body).toEqual(test.writes[0].body);
    expect(test.threads.get("new-pin")?.messages).toHaveLength(1);
  } finally {
    await release();
  }
  expect(screen.getAllByText(waiting)).toHaveLength(1);
});

it("does not replace a newer solved snapshot with an older send receipt", async () => {
  const test = setup();
  test.open(pinA.id);
  await screen.findByText(waiting);
  const release = test.holdReceipt();
  type("Slow receipt");
  fireEvent.click(send());
  await waitFor(() =>
    expect(test.threads.get(pinA.id)!.messages).toHaveLength(3),
  );
  test.updateWorkflow(pinA.id, "done", "Solution after send");
  await screen.findByText("Solution after send");
  const fresh = test.delayThread(pinA.id);
  try {
    await release();
    await waitFor(() => expect(field().value).toBe(""));
    expect(screen.getAllByText("Slow receipt")).toHaveLength(1);
    expect(screen.queryByText(waiting)).toBeNull();
  } finally {
    await release();
    await fresh();
  }
});

it("shows waiting if a retried request commits for the first time at a newer revision", async () => {
  const test = setup();
  test.create();
  type("First successful attempt");
  test.fail("unsent");
  fireEvent.click(send());
  await screen.findByRole("alert");
  expect(test.threads.has("new-pin")).toBe(false);
  test.replyFromAnotherEditor(pinA.id, "Concurrent unrelated reply");
  test.cacheThread(pinA.id);
  const release = test.delayThread("new-pin");
  try {
    fireEvent.click(send());
    await screen.findByText(waiting);
    expect(screen.getByText("First successful attempt")).toBeTruthy();
    expect(test.writes.map(({ revision }) => revision)).toEqual(['"4"', '"5"']);
    expect(test.writes[1].body).toEqual(test.writes[0].body);
  } finally {
    await release();
  }
});

it("does not show waiting if the stream already announced a newer solution but its history is still loading", async () => {
  const test = setup();
  const release = test.holdReceipt();
  const releaseThread = test.delayThread("new-pin");
  test.create();
  type("Solved before receipt");
  fireEvent.click(send());
  try {
    await waitFor(() => expect(test.threads.has("new-pin")).toBe(true));
    test.updateWorkflow("new-pin", "done", "Newer solution");
    await release();
    await screen.findByPlaceholderText("Reply to this pin…");
    expect(screen.queryByText(waiting)).toBeNull();
  } finally {
    await release();
    await releaseThread();
  }
  await screen.findByText("Newer solution");
  expect(screen.queryByText(waiting)).toBeNull();
});

it("does not show waiting after the original note on a cold replay of a solved and reopened thread", async () => {
  const test = setup();
  test.create();
  type("Already answered note");
  test.fail("network");
  fireEvent.click(send());
  await screen.findByRole("alert");
  test.updateWorkflow("new-pin", "done", "Existing solution");
  test.replyFromAnotherEditor("new-pin", "Actual unanswered reply", false);
  const release = test.delayThread("new-pin");
  try {
    fireEvent.click(send());
    await screen.findByPlaceholderText("Reply to this pin…");
    expect(screen.queryByText(waiting)).toBeNull();
  } finally {
    await release();
  }
  await screen.findByText(waiting);
  expect(
    screen.getByText(waiting).closest("li")?.previousElementSibling
      ?.textContent,
  ).toBe("Actual unanswered reply");
});

it("does not reopen a newly created pin when a newer scene read has already observed its deletion", async () => {
  const test = setup({ observePins: true });
  const release = test.holdReceipt();
  test.create();
  type("Removed after commit");
  fireEvent.click(send());
  try {
    await waitFor(() => expect(test.threads.has("new-pin")).toBe(true));
    test.deletePin("new-pin");
    await waitFor(() => {
      const state = test.client.getQueryState(
        projectKeys.commentPins(projectId),
      );
      const snapshot = state?.data as { headers: Headers } | undefined;
      expect(snapshot?.headers.get("ETag")).toBe('"6"');
    });
    await release();
    await screen.findByText(/original comment pin no longer exists/i);
    expect(screen.queryByText(waiting)).toBeNull();
    expect(test.reads).not.toContain(`${pinsUrl}/new-pin/thread`);
  } finally {
    await release();
  }
});

it("still refreshes a confirmed thread on its revision event if the first GET failed", async () => {
  const test = setup();
  test.setThreadReadFailure("new-pin", true);
  test.create();
  type("Note with a retryable history read");
  fireEvent.click(send());
  await screen.findByText(/could not load the comment thread/i);
  expect(screen.getByText(waiting)).toBeTruthy();
  test.setThreadReadFailure("new-pin", false);
  test.announceRevision();
  await waitFor(() =>
    expect(screen.queryByText(/could not load the comment thread/i)).toBeNull(),
  );
  expect(screen.getAllByText(waiting)).toHaveLength(1);
  expect(
    test.reads.filter((url) => url === `${pinsUrl}/new-pin/thread`),
  ).toHaveLength(2);
});

it("replaces one per-pin workflow response across refresh, switch, solution and follow-up", async () => {
  const test = setup();
  const waiting = "Waiting for an agent.";

  const working = "An agent is working on this.";
  const solution = "Private agent solution A";
  test.updateWorkflow(pinA.id, "not_in_progress");
  test.updateWorkflow(pinB.id, "in_progress");
  test.open(pinA.id);
  await screen.findByText(waiting);
  expect(screen.getAllByText(waiting)).toHaveLength(1);
  expect(
    screen.getByText(waiting).closest("li")?.previousElementSibling
      ?.textContent,
  ).toBe("Editor reply A");
  expect(screen.queryByText(working)).toBeNull();

  test.open(pinB.id);
  await screen.findByText(working);
  expect(screen.getAllByText(working)).toHaveLength(1);
  expect(screen.queryByText(waiting)).toBeNull();
  test.open(pinA.id);
  await screen.findByText(waiting);
  test.updateWorkflow(pinA.id, "in_progress");
  await screen.findByText(working);
  expect(screen.queryByText(waiting)).toBeNull();

  test.updateWorkflow(pinA.id, "done", solution);
  await screen.findByText(solution);
  expect(screen.queryByText(working)).toBeNull();
  expect(screen.queryByText(waiting)).toBeNull();
  fireEvent.click(closeComment());
  test.client.removeQueries({
    queryKey: projectKeys.commentThread(projectId, pinA.id),
  });
  test.open(pinA.id);
  await screen.findByText(solution);
  expect(screen.queryByText(working)).toBeNull();
  expect(screen.queryByText(waiting)).toBeNull();

  type("Another question");
  fireEvent.click(send());
  await screen.findByText(waiting);
  expect(screen.getAllByText(waiting)).toHaveLength(1);
  expect(
    screen.getByText(waiting).closest("li")?.previousElementSibling
      ?.textContent,
  ).toBe("Another question");
  expect(screen.getByText(solution)).toBeTruthy();
  test.open(pinB.id);
  await screen.findByText(working);
  expect(screen.queryByText(solution)).toBeNull();
  expect(screen.queryByText(waiting)).toBeNull();
});

it("deletes the displayed pin and clears its panel and projection even if the list refresh fails", async () => {
  const test = setup({ observePins: true });
  test.open(pinA.id);
  await screen.findByText("Editor reply A");
  await screen.findByText("Scene marker pin-a");
  expect(commentFrame()).toBe("1,0,0");
  expect(
    screen.getByTestId("comment-frame-marker-half-extent").textContent,
  ).toBe("16");

  const remove = deleteComment();
  expect(remove.nextElementSibling).toBe(closeComment());
  test.failPinRefresh();
  fireEvent.click(remove);

  await waitFor(() => {
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(screen.queryByText("Scene marker pin-a")).toBeNull();
  });
  expect(screen.getByText("Scene marker pin-b")).toBeTruthy();
  expect(commentFrame()).toBe("");
  expect(readDesktopCommentSelection(test.store.getState())).toBeNull();
  expect(test.deletes).toEqual([
    { url: `${pinsUrl}/${pinA.id}`, revision: '"4"' },
  ]);
  expect(test.threads.has(pinA.id)).toBe(false);
});

it.each([pinB.id, pinA.id])(
  "scopes delayed success to the deleted pin after switching to %s",
  async (selected) => {
    const test = setup({ observePins: true });
    test.open(pinA.id);
    await screen.findByText("Editor reply A");
    await screen.findByText("Scene marker pin-a");
    const release = test.delayWrite();
    try {
      const remove = deleteComment();
      act(() => {
        fireEvent.click(remove);
        fireEvent.click(remove);
      });
      await waitFor(() => expect(test.deletes).toHaveLength(1));
      await waitFor(() => expect(remove.disabled).toBe(true));
      test.open(pinB.id);
      await screen.findByText("Editor reply B");
      if (selected === pinA.id) {
        test.open(pinA.id);
        await screen.findByText("Editor reply A");
      }
    } finally {
      await release();
    }
    await waitFor(() =>
      expect(screen.queryByText("Scene marker pin-a")).toBeNull(),
    );
    expect(test.deletes).toEqual([
      { url: `${pinsUrl}/${pinA.id}`, revision: '"4"' },
    ]);
    if (selected === pinB.id) {
      expect(screen.getByText("Editor reply B")).toBeTruthy();
      expect(readDesktopCommentSelection(test.store.getState())).toEqual({
        kind: "comment",
        id: pinB.id,
      });
      expect(commentFrame()).toBe("2,0,0");
    } else {
      await waitFor(() =>
        expect(screen.queryByRole("complementary")).toBeNull(),
      );
      expect(readDesktopCommentSelection(test.store.getState())).toBeNull();
      expect(commentFrame()).toBe("");
    }
  },
);

it("keeps the selected marker and thread on a rejected delete and reports the server error", async () => {
  const test = setup({ observePins: true });
  test.open(pinA.id);
  await screen.findByText("Editor reply A");
  await screen.findByText("Scene marker pin-a");
  test.failDeletion("The project changed. Refresh and retry.");
  const remove = deleteComment();
  const release = test.delayPinRefresh();
  try {
    fireEvent.click(remove);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "The project changed. Refresh and retry.",
    );
  } finally {
    await release();
  }
  expect(readDesktopCommentSelection(test.store.getState())).toEqual({
    kind: "comment",
    id: pinA.id,
  });
  expect(commentFrame()).toBe("1,0,0");
  expect(screen.getByText("Editor reply A")).toBeTruthy();
  expect(screen.getByText("Scene marker pin-a")).toBeTruthy();
  expect(remove.disabled).toBe(false);
  test.open(pinB.id);
  await screen.findByText("Editor reply B");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(test.deletes).toHaveLength(1);
});

it("does not offer deletion on a draft, to a viewer or on mobile; X only closes", async () => {
  const test = setup({ observePins: true });
  test.create();
  expect(
    screen.getByRole("complementary", { name: "New comment" }),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Delete comment" })).toBeNull();
  fireEvent.click(closeComment());
  test.open(pinA.id);
  await screen.findByText("Editor reply A");
  await screen.findByText("Scene marker pin-a");
  fireEvent.click(closeComment());
  expect(screen.queryByRole("complementary")).toBeNull();
  expect(screen.getByText("Scene marker pin-a")).toBeTruthy();
  test.readOnly();
  test.open(pinA.id);
  expect(
    screen.getByRole("complementary", { name: "Comment thread" }),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Delete comment" })).toBeNull();
  identity.mobile = true;
  test.open(pinB.id);
  expect(screen.queryByRole("complementary")).toBeNull();
  expect(test.deletes).toEqual([]);
});

it("focuses the new comment field immediately on entering a draft", () => {
  const test = setup();
  test.sceneControl.focus();
  test.create();
  expect(document.activeElement).toBe(field());
});

it("focuses a cached reply immediately when its pin is opened", async () => {
  const test = setup();
  test.cacheThread(pinA.id);
  const release = test.delayThread(pinA.id);
  test.sceneControl.focus();
  test.open(pinA.id);
  expect(document.activeElement).toBe(field());
  await release();
});

it("focuses an uncached reply once the selected thread is ready", async () => {
  const test = setup();
  const release = test.delayThread(pinA.id);
  test.sceneControl.focus();
  test.open(pinA.id);
  expect(field().disabled).toBe(true);
  expect(document.activeElement).toBe(test.sceneControl);
  await release();
  await screen.findByText("Editor reply A");
  expect(document.activeElement).toBe(field());
});

it("focuses a different cached reply while a save is in flight without allowing a second send", async () => {
  const test = setup();
  test.cacheThread(pinA.id);
  test.cacheThread(pinB.id);
  const release = test.delayWrite();
  try {
    test.open(pinA.id);
    type("Reply being saved");
    fireEvent.submit(send().form!);
    await waitFor(() => expect(test.writes).toHaveLength(1));

    test.sceneControl.focus();
    test.open(pinB.id);
    expect(document.activeElement).toBe(field());
    type("Another draft");
    expect(field().value).toBe("Another draft");
    expect(send().disabled).toBe(true);
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(test.writes).toHaveLength(1);
    test.otherControl.focus();
  } finally {
    await release();
  }
  await waitFor(() => expect(send().disabled).toBe(false));
  expect(document.activeElement).toBe(test.otherControl);
  expect(field().value).toBe("Another draft");
  expect(test.writes).toHaveLength(1);
});

it("keeps autofocus pending when the sending thread is explicitly reopened", async () => {
  const test = setup();
  test.cacheThread(pinA.id);
  const release = test.delayWrite();
  try {
    test.open(pinA.id);
    type("Reply being saved");
    fireEvent.submit(send().form!);
    await waitFor(() => expect(test.writes).toHaveLength(1));
    fireEvent.keyDown(window, { key: "Escape" });
    test.sceneControl.focus();
    test.open(pinA.id);
    expect(field().disabled).toBe(true);
    expect(document.activeElement).toBe(test.sceneControl);
  } finally {
    await release();
  }
  await waitFor(() => expect(document.activeElement).toBe(field()));
});

it("returns focus to the saved pin on Escape only when focus was in the panel", () => {
  const test = setup();
  test.cacheThread(pinA.id);
  test.open(pinA.id);
  expect(document.activeElement).toBe(field());
  // A held Escape after marker cancellation is not another dismissal.
  fireEvent.keyDown(field(), { key: "Escape", repeat: true });
  expect(document.activeElement).toBe(field());
  fireEvent.keyDown(field(), { key: "Escape" });
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Pin A marker" }),
  );

  test.open(pinA.id);
  test.otherControl.focus();
  fireEvent.keyDown(test.otherControl, { key: "Escape" });
  expect(document.activeElement).toBe(test.otherControl);
});

it.each(["leaves it there", "then moves back"])(
  "does not focus a delayed reply if the user moved focus and %s",
  async (move) => {
    const test = setup();
    const release = test.delayThread(pinA.id);
    test.sceneControl.focus();
    test.open(pinA.id);
    test.otherControl.focus();
    if (move === "then moves back") test.sceneControl.focus();
    await release();
    await screen.findByText("Editor reply A");
    expect(document.activeElement).toBe(
      move === "then moves back" ? test.sceneControl : test.otherControl,
    );
  },
);

it("does not focus a stale reply after switching pins", async () => {
  const test = setup();
  const release = test.delayThread(pinA.id);
  test.open(pinA.id);
  expect(test.reads).toContain(`${pinsUrl}/${pinA.id}/thread`);
  test.cacheThread(pinB.id);
  test.open(pinB.id);
  expect(document.activeElement).toBe(field());
  test.otherControl.focus();
  await release();
  expect(screen.queryByText("Editor reply A")).toBeNull();
  expect(screen.getByText("Editor reply B")).toBeTruthy();
  expect(document.activeElement).toBe(test.otherControl);
});

it("switches A to B to an object and back to A with a pending history", async () => {
  const test = setup();
  const release = test.delayThread(pinA.id);
  test.open(pinA.id);
  expect(test.reads).toContain(`${pinsUrl}/${pinA.id}/thread`);
  test.cacheThread(pinB.id);
  test.open(pinB.id);
  expect(await screen.findByText("Editor reply B")).toBeTruthy();
  expect(screen.queryByText("Editor reply A")).toBeNull();
  test.selectObject("mesh");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(test.store.getState().sceneInteraction.selectedTarget).toEqual({
    kind: "object",
    id: "mesh",
  });
  await release();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByText("Editor reply A")).toBeNull();
  test.open(pinA.id);
  expect(await screen.findByText("Editor reply A")).toBeTruthy();
  expect(screen.queryByText("Editor reply B")).toBeNull();
  expect(test.store.getState().sceneInteraction.selectedTarget).toEqual({
    kind: "comment",
    id: pinA.id,
  });
});

it("does not focus a reply after dismissing its still-loading pin", async () => {
  const test = setup();
  const release = test.delayThread(pinA.id);
  test.open(pinA.id);
  expect(test.reads).toContain(`${pinsUrl}/${pinA.id}/thread`);
  fireEvent.keyDown(window, { key: "Escape" });
  test.otherControl.focus();
  await release();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(document.activeElement).toBe(test.otherControl);
});

it("does not refocus after saving a draft, but focuses that pin when explicitly reopened", async () => {
  const test = setup();
  const release = test.delayThread("new-pin");
  test.create();
  type("Draft to save");
  test.otherControl.focus();
  fireEvent.submit(send().form!);
  await screen.findByPlaceholderText("Reply to this pin…");
  expect(document.activeElement).toBe(test.otherControl);
  await release();
  await screen.findByText("Draft to save");
  expect(document.activeElement).toBe(test.otherControl);
  fireEvent.keyDown(window, { key: "Escape" });
  test.open("new-pin");
  expect(document.activeElement).toBe(field());
});

it("creates a pin with a public first message on Enter and ignores an immediate second Enter", async () => {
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
  const composer = field();
  expect(document.activeElement).toBe(composer);
  act(() => {
    fireEvent.keyDown(composer, { key: "Enter" });
    fireEvent.keyDown(composer, { key: "Enter", repeat: true });
  });
  expect(
    await within(await screen.findByRole("list")).findByText("New scene note"),
  ).toBeTruthy();
  expect(readDesktopCommentSelection(test.store.getState())).toEqual({
    kind: "comment",
    id: "new-pin",
  });
  expect(test.writes).toEqual([
    {
      url: `${pinsUrl}/thread`,
      revision: '"4"',
      body: {
        position: [3, 4, 5],
        scene_object_id: "instance-a",
        text: "New scene note",
        client_message_id: expect.stringMatching(/^[a-f0-9-]{36}$/),
      },
    },
  ]);
  expect(test.threads.get("new-pin")?.pin.text).toBe("New scene note");
  expect(test.threads.get("new-pin")?.pin.scene_object_id).toBe("instance-a");
  expect(screen.queryByText(/first message is public/i)).toBeNull();
  expect(
    test.client.getQueryState(projectKeys.detail(projectId))?.isInvalidated,
  ).toBe(true);
  expect(test.reads).toContain(`${pinsUrl}/new-pin/thread`);
});

it("sends a reply on Enter only from the focused composer and leaves Shift+Enter and IME confirmation alone", async () => {
  const test = setup();
  test.open(pinA.id);
  await screen.findByText("Editor reply A");

  type("  ");
  expect(send().disabled).toBe(true);
  fireEvent.keyDown(field(), { key: "Enter" });
  expect(test.writes).toEqual([]);

  type("Two lines");
  test.otherControl.focus();
  fireEvent.keyDown(test.otherControl, { key: "Enter" });
  field().focus();
  expect(fireEvent.keyDown(field(), { key: "Enter", shiftKey: true })).toBe(
    true,
  );
  expect(fireEvent.keyDown(field(), { key: "Enter", isComposing: true })).toBe(
    true,
  );
  expect(test.writes).toEqual([]);

  // The DOM harness does not insert the native Shift+Enter newline.
  type("Two lines\nSecond line");
  fireEvent.keyDown(field(), { key: "Enter" });
  await within(screen.getByRole("list")).findByText("Two lines Second line");
  expect(test.writes).toEqual([
    {
      url: `${pinsUrl}/pin-a/thread`,
      revision: '"4"',
      body: {
        text: "Two lines\nSecond line",
        client_message_id: expect.any(String),
      },
    },
  ]);
});

it("appends an ordinary reply and follows another editor's reply without refreshing a closed thread", async () => {
  const test = setup();
  test.open(pinB.id);
  await screen.findByText("Editor reply B");
  test.open(pinA.id);
  await screen.findByText("Editor reply A");
  type("Please check the light");
  test.otherControl.focus();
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
  expect(document.activeElement).toBe(test.otherControl);
  type("Unsent follow-up");
  test.replyFromAnotherEditor(pinA.id, "Adjusted the light");
  await screen.findByText("Adjusted the light");
  expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual(
    [
      pinA.text,
      "Editor reply A",
      "Please check the light",
      "Adjusted the light",
      "Waiting for an agent.",
    ],
  );
  expect(field().value).toBe("Unsent follow-up");
  expect(document.activeElement).toBe(test.otherControl);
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

it("SPEC group recovery deadlock: reads a committed receipt without replaying and releases the next reply", async () => {
  const test = setup({ observeProject: true, observePins: true });
  await screen.findByText("Scene marker pin-a");
  test.createGroup();
  type("Original group note with a file");
  fireEvent.change(screen.getByLabelText("Choose comment files"), {
    target: {
      files: [
        new File(["original"], "original.pdf", { type: "application/pdf" }),
      ],
    },
  });
  await screen.findByRole("button", { name: "Remove original.pdf" });
  test.fail("network");
  fireEvent.click(send());
  const check = await screen.findByRole("button", {
    name: "Check original save",
  });
  expect(getLatestObservedProjectRevision(projectId)).toBe(5);
  expect(test.writes).toHaveLength(1);
  const key = test.writes[0].body.client_message_id;
  fireEvent.click(check);
  await screen.findByText("Original group note with a file", { exact: true });
  expect(test.receiptReads).toEqual([`${pinsUrl}/thread-receipts/${key}`]);
  expect(test.writes).toHaveLength(1);
  expect(test.threads.get("new-pin")?.messages).toHaveLength(1);
  expect(
    test.threads.get("new-pin")?.messages[0].file_attachments,
  ).toHaveLength(1);

  test.open(pinB.id);
  await screen.findByText("Editor reply B");
  type("Unrelated reply after confirmation");
  expect(send().disabled).toBe(false);
  fireEvent.click(send());
  await screen.findByText("Unrelated reply after confirmation");
  expect(test.writes.map(({ url }) => url)).toEqual([
    `${pinsUrl}/thread`,
    `${pinsUrl}/pin-b/thread`,
  ]);
  expect(test.writes[1].body.client_message_id).not.toBe(key);
});

it("SPEC group recovery deadlock: no receipt after closing a never-sent attempt leaves an explicit escape", async () => {
  const test = setup({ observeProject: true, observePins: true });
  await screen.findByText("Scene marker pin-a");
  test.createGroup();
  type("Preserve this unconfirmed text");
  fireEvent.change(screen.getByLabelText("Choose comment files"), {
    target: {
      files: [new File(["unsent"], "unsent.pdf", { type: "application/pdf" })],
    },
  });
  await screen.findByRole("button", { name: "Remove unsent.pdf" });
  test.fail("unsent");
  fireEvent.click(send());
  await screen.findByRole("button", { name: "Check original save" });
  const key = test.writes[0].body.client_message_id;
  fireEvent.click(closeComment());
  expect(
    screen.queryByRole("button", { name: "Retry original comment" }),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Check original save" }));
  await screen.findByText(/no saved comment was found/i);
  expect(test.writes).toHaveLength(1);
  expect(test.threads.has("new-pin")).toBe(false);
  expect(test.receiptReads).toEqual([`${pinsUrl}/thread-receipts/${key}`]);

  test.createGroup();
  type("Different note at a newly picked contact");
  fireEvent.click(
    screen.getByRole("button", { name: "Continue with a new comment" }),
  );
  expect(screen.getByText("Preserve this unconfirmed text")).toBeTruthy();
  expect(
    screen
      .getByRole("link", { name: "Download original unsent.pdf" })
      .getAttribute("href"),
  ).toBe("data:application/octet-stream;base64,dW5zZW50");
  expect(field().value).toBe("Different note at a newly picked contact");
  expect(send().disabled).toBe(false);
  fireEvent.click(send());
  await screen.findByText("Different note at a newly picked contact");
  expect(test.writes).toHaveLength(2);
  expect(test.writes[1].body.client_message_id).not.toBe(key);
  expect(test.writes[1].body.file_attachments).toBeUndefined();
  expect(test.threads.get("new-pin")?.messages).toHaveLength(1);
});

it.each([false, true])(
  "SPEC probe: preserves edits after abandoning an uncertain group send (mobile=%s)",
  async (mobile) => {
    identity.mobile = mobile;
    const test = setup({ observeProject: true, observePins: true });
    const input = () =>
      screen.getByRole<HTMLTextAreaElement>("textbox", {
        name: mobile ? "Comment text" : "Comment message",
      });
    if (!mobile) await screen.findByText("Scene marker pin-a");
    test.createGroup();
    fireEvent.change(input(), { target: { value: "Original sent version" } });
    test.fail("unsent");
    fireEvent.click(send());
    const check = await screen.findByRole("button", {
      name: "Check original save",
    });
    fireEvent.change(input(), {
      target: { value: "New edit in the still-open composer" },
    });
    fireEvent.click(check);
    await screen.findByText(/no saved comment was found/i);
    fireEvent.click(
      screen.getByRole("button", { name: "Continue with a new comment" }),
    );
    expect(
      screen.getByText("Original sent version", { selector: "p" }),
    ).toBeTruthy();
    expect(
      screen.getByText("New edit in the still-open composer", {
        selector: "p",
      }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Restore newer draft here" }),
    ).toBeNull();
    expect(test.writes).toHaveLength(1);
    test.createGroup(true);
    fireEvent.change(input(), {
      target: { value: "An unrelated draft at the fresh contact" },
    });
    expect(
      screen.queryByRole("button", { name: "Restore newer draft here" }),
    ).toBeNull();
    expect(input().value).toBe("An unrelated draft at the fresh contact");
    fireEvent.change(input(), { target: { value: "" } });
    fireEvent.click(
      screen.getByRole("button", { name: "Restore newer draft here" }),
    );
    expect(input().value).toBe("New edit in the still-open composer");
    expect(test.writes).toHaveLength(1);
    fireEvent.click(send());
    await waitFor(() =>
      expect(test.threads.get("new-pin")?.pin.text).toBe(
        "New edit in the still-open composer",
      ),
    );
    expect(test.writes.map(({ body }) => body.scene_object_id)).toEqual([
      "instance-a",
      "instance-b",
    ]);
    expect(test.writes[1].body.position).toEqual([6, 7, 8]);
    expect(test.writes[1].body.client_message_id).not.toBe(
      test.writes[0].body.client_message_id,
    );
    expect(test.writes).toHaveLength(2);
    expect(test.writes[1].body.text).toBe(
      "New edit in the still-open composer",
    );
    // The explicit restore is an ordinary draft on the new contact. Its own
    // successful Send must consume the restored text, not carry it as a reply.
    if (mobile) {
      expect(test.store.getState().mobilePointSelection).toBeNull();
      expect(
        screen.queryByRole("textbox", { name: "Comment text" }),
      ).toBeNull();
    } else {
      expect(input().value).toBe("");
      expect(send().disabled).toBe(true);
    }
  },
);

it.each([
  { mobile: false, screenshot: "unchanged" },
  { mobile: true, screenshot: "remove" },
  { mobile: false, screenshot: "replace" },
] as const)(
  "SPEC probe: preserves edits and attachment removals after receipt check (mobile=$mobile, screenshot=$screenshot)",
  async ({ mobile, screenshot }) => {
    identity.mobile = mobile;
    const test = setup({
      capture: true,
      captureMetadata: true,
      observeProject: true,
      observePins: true,
    });
    const restoreScreenshot = mockScreenshot();
    const input = () =>
      screen.getByRole<HTMLTextAreaElement>("textbox", {
        name: mobile ? "Comment text" : "Comment message",
      });
    function choose(...names: string[]) {
      fireEvent.change(screen.getByLabelText("Choose comment files"), {
        target: {
          files: names.map(
            (name) => new File([name], name, { type: "application/pdf" }),
          ),
        },
      });
    }
    try {
      if (!mobile) await screen.findByText("Scene marker pin-a");
      test.createGroup();
      fireEvent.change(input(), {
        target: { value: "Original with files and screenshot" },
      });
      choose("original.pdf", "removed.pdf");
      await screen.findByRole("button", { name: "Remove removed.pdf" });
      startScreenshot();
      await screen.findByLabelText("Annotation canvas");
      test.fail("network");
      fireEvent.click(send());
      const check = await screen.findByRole("button", {
        name: "Check original save",
      });
      const release = test.holdReceipt();
      fireEvent.click(check);
      await waitFor(() => expect(test.receiptReads).toHaveLength(1));
      fireEvent.change(input(), {
        target: { value: "Late reply with a new file only" },
      });
      // Reauthoring the exact same text is still a new edit, not the sent version.
      const expectedDraft = mobile
        ? "Late reply with a new file only"
        : "Original with files and screenshot";
      if (!mobile)
        fireEvent.change(input(), { target: { value: expectedDraft } });
      if (screenshot !== "unchanged") {
        fireEvent.keyDown(input(), { key: "Escape" });
        expect(screen.queryByLabelText("Annotation canvas")).toBeNull();
      }
      if (screenshot === "replace") {
        vi.mocked(HTMLCanvasElement.prototype.toDataURL).mockReturnValue(
          "data:image/png;base64,BBBB",
        );
        startScreenshot();
        await screen.findByLabelText("Annotation canvas");
      }
      const remove = screen.getByRole<HTMLButtonElement>("button", {
        name: "Remove removed.pdf",
      });
      expect(remove.disabled).toBe(false);
      fireEvent.click(remove);
      choose("late.pdf");
      await screen.findByRole("button", { name: "Remove late.pdf" });
      await release();
      await screen.findByText("Your unsent draft is now a reply to this pin.");
      expect(input().value).toBe(expectedDraft);
      expect(Boolean(screen.queryByLabelText("Annotation canvas"))).toBe(
        screenshot === "replace",
      );
      expect(
        screen.queryByRole("button", { name: "Remove original.pdf" }),
      ).toBeNull();
      expect(
        screen.queryByRole("button", { name: "Remove removed.pdf" }),
      ).toBeNull();
      expect(
        screen.getByRole("button", { name: "Remove late.pdf" }),
      ).toBeTruthy();
      expect(test.writes).toHaveLength(1);
      expect(test.threads.get("new-pin")?.messages).toHaveLength(1);
      expect(
        test.threads.get("new-pin")?.messages[0].file_attachments,
      ).toHaveLength(2);
      expect(test.writes[0].body.annotation?.png_base64).toBe("AAAA");
      fireEvent.click(send());
      await waitFor(() =>
        expect(test.threads.get("new-pin")?.messages).toHaveLength(2),
      );
      expect(test.writes[1].url).toBe(`${pinsUrl}/new-pin/thread`);
      expect(
        test.writes[1].body.file_attachments?.map(({ filename }) => filename),
      ).toEqual(["late.pdf"]);
      expect(test.writes[1].body.annotation?.png_base64).toBe(
        screenshot === "replace" ? "BBBB" : undefined,
      );
    } finally {
      restoreScreenshot();
    }
  },
);

describe.each(["desktop", "touch"] as const)(
  "reviewed group repair text ownership (%s)",
  (layout) => {
    it.each([
      { settle: "POST", edited: true },
      { settle: "POST", edited: false },
      { settle: "receipt GET", edited: true },
      { settle: "receipt GET", edited: false },
      { settle: "exact retry", edited: true },
      { settle: "exact retry", edited: false },
    ])(
      "settles via $settle (newer text: $edited)",
      async ({ settle, edited }) => {
        const mobile = (identity.mobile = layout === "touch");
        const test = setup({ observePins: true });
        const originalText = "Original group comment";
        const repairedText = "Edited in the repair dialog only";
        // Retry also covers a newer edit with the same trimmed wire text.
        const laterText =
          settle === "exact retry"
            ? ` ${originalText} `
            : "A later unsent reply";
        const createUrl = `${pinsUrl}/thread`;
        const retry = { name: "Retry original comment" };
        const edit = { name: "Edit recovered comment draft" };
        const pendingLink = { name: "Pending project link" };
        if (!mobile) await screen.findByText("Scene marker pin-a");
        test.createGroup();
        const ordinaryInput = field();
        type(originalText);
        chooseAttachment("Link another project");
        fireEvent.click(
          await screen.findByRole("button", { name: "Reference one" }),
        );
        test.fail("unsent");
        fireEvent.click(send());
        await screen.findByRole("button", retry);
        fireEvent.click(
          within(screen.getByRole("group", pendingLink)).getByRole("button", {
            name: "Remove project link",
          }),
        );
        if (edited) type(laterText);
        test.removeFirstReference();
        fireEvent.click(screen.getByRole("button", retry));
        fireEvent.click(await screen.findByRole("button", edit));
        const dialog = within(screen.getByRole("dialog", edit));
        expect(dialog.getByRole<HTMLTextAreaElement>("textbox").value).toBe(
          originalText,
        );
        fireEvent.change(dialog.getByRole("textbox"), {
          target: { value: repairedText },
        });
        fireEvent.click(
          dialog.getByRole("button", { name: "Remove project link" }),
        );
        expect(ordinaryInput.value).toBe(edited ? laterText : originalText);
        expect(test.wireBodies).toEqual([
          test.wireBodies[0],
          test.wireBodies[0],
        ]);
        expect(test.threads.has("new-pin")).toBe(false);

        if (settle === "receipt GET") test.fail("network");
        if (settle === "exact retry") test.fail("unsent");
        fireEvent.click(dialog.getByRole("button", { name: "Send comment" }));
        if (settle === "receipt GET") {
          fireEvent.click(
            await screen.findByRole("button", { name: "Check original save" }),
          );
          await waitFor(() =>
            expect(test.receiptReads).toEqual([
              `${pinsUrl}/thread-receipts/${test.writes[2].body.client_message_id}`,
            ]),
          );
        } else if (settle === "exact retry") {
          fireEvent.click(await screen.findByRole("button", retry));
        }

        await waitFor(() => {
          expect(screen.queryByRole("dialog", edit)).toBeNull();
          expect(screen.queryByRole("button", retry)).toBeNull();
          expect(
            screen.queryByRole("button", { name: "Check original save" }),
          ).toBeNull();
        });
        const count = settle === "exact retry" ? 4 : 3;
        expect(test.writes).toHaveLength(count);
        const [original, originalRetry, repaired, repairedRetry] = test.writes;
        const contact = { position: [3, 4, 5], scene_object_id: "instance-a" };
        expect(original.body).toStrictEqual({
          ...contact,
          client_message_id: expect.any(String),
          text: originalText,
          linked_project_id: linkedProjects[1].id,
        });
        expect(originalRetry).toEqual(original);
        expect(repaired).toStrictEqual({
          url: createUrl,
          revision: original.revision,
          sessionId: test.sessionId,
          body: {
            ...contact,
            client_message_id: expect.any(String),
            text: repairedText,
          },
        });
        expect(repaired.body.client_message_id).not.toBe(
          original.body.client_message_id,
        );
        if (repairedRetry) {
          expect(repairedRetry).toEqual(repaired);
          expect(test.wireBodies[3]).toBe(test.wireBodies[2]);
        }
        if (settle !== "receipt GET") expect(test.receiptReads).toEqual([]);
        const texts = () =>
          test.threads.get("new-pin")?.messages.map(({ text }) => text);
        expect(texts()).toEqual([repairedText]);
        if (!edited) {
          expect(
            screen.queryByText("Your unsent draft is now a reply to this pin."),
          ).toBeNull();
          if (mobile) {
            expect(
              screen.queryByRole("textbox", { name: "Comment text" }),
            ).toBeNull();
            expect(test.store.getState().mobilePointSelection).toBeNull();
          } else {
            expect(field().value).toBe("");
            expect(send().disabled).toBe(true);
          }
          return;
        }

        expect(
          screen.queryByRole("textbox", {
            name: mobile ? "Comment text" : "Comment message",
          }),
        ).toBe(ordinaryInput);
        expect(ordinaryInput.value).toBe(laterText);
        expect(
          screen.getByText("Your unsent draft is now a reply to this pin."),
        ).toBeTruthy();
        if (mobile)
          expect(test.store.getState().mobilePointSelection).toEqual({
            kind: "comment",
            id: "new-pin",
          });
        fireEvent.click(send());
        await waitFor(() =>
          expect(texts()).toEqual([repairedText, laterText.trim()]),
        );
        expect(test.writes).toHaveLength(count + 1);
        expect(test.writes.at(-1)).toStrictEqual({
          url: `${pinsUrl}/new-pin/thread`,
          revision: '"5"',
          body: {
            client_message_id: expect.any(String),
            text: laterText.trim(),
          },
        });
      },
    );
  },
);

it.each([
  { path: "receipt", mobile: false, edit: "untouched" },
  { path: "receipt", mobile: false, edit: "same project" },
  { path: "receipt", mobile: true, edit: "same project" },
  { path: "receipt", mobile: false, edit: "different project" },
  { path: "receipt", mobile: false, edit: "removed" },
  { path: "retry", mobile: false, edit: "same project" },
  { path: "retry", mobile: false, edit: "untouched" },
  { path: "initial POST", mobile: true, edit: "untouched" },
  { path: "initial POST", mobile: true, edit: "none" },
  { path: "retry", mobile: false, edit: "none" },
  { path: "receipt", mobile: false, edit: "none" },
] as const)(
  "settles only the submitted group link ($path, $edit, mobile=$mobile)",
  async ({ path, mobile, edit }) => {
    identity.mobile = mobile;
    const test = setup({ observePins: true });
    const pendingLink = { name: "Pending project link" };
    const newerText = "New unsent reply";
    async function attach(project: (typeof linkedProjects)[number]) {
      chooseAttachment("Link another project");
      fireEvent.click(
        await screen.findByRole("button", { name: project.name }),
      );
      expect(
        within(screen.getByRole("group", pendingLink)).getByText(project.name),
      ).toBeTruthy();
    }

    if (!mobile) await screen.findByText("Scene marker pin-a");
    test.createGroup();
    type("Original group comment");
    const original = linkedProjects[1];
    await attach(original);
    const replacement =
      edit === "same project"
        ? original
        : edit === "different project"
          ? linkedProjects[2]
          : undefined;
    const release = test.holdReceipt();
    try {
      if (path === "receipt") test.fail("network");
      if (path === "retry") test.fail("unsent");
      fireEvent.click(send());
      if (path === "receipt") {
        fireEvent.click(
          await screen.findByRole("button", { name: "Check original save" }),
        );
        await waitFor(() =>
          expect(test.receiptReads).toEqual([
            `${pinsUrl}/thread-receipts/${test.writes[0].body.client_message_id}`,
          ]),
        );
      } else if (path === "retry") {
        await screen.findByRole("button", { name: "Retry original comment" });
      } else {
        await waitFor(() => expect(test.threads.has("new-pin")).toBe(true));
      }

      if (edit !== "none") type(newerText);
      if (edit !== "untouched" && edit !== "none") {
        const remove = within(
          screen.getByRole("group", pendingLink),
        ).getByRole<HTMLButtonElement>("button", {
          name: "Remove project link",
        });
        expect(remove.disabled).toBe(false);
        fireEvent.click(remove);
        expect(screen.queryByRole("group", pendingLink)).toBeNull();
        if (replacement) await attach(replacement);
      }
      if (path === "retry") {
        fireEvent.click(
          screen.getByRole("button", { name: "Retry original comment" }),
        );
        await waitFor(() => expect(test.threads.has("new-pin")).toBe(true));
        expect(test.wireBodies[1]).toBe(test.wireBodies[0]);
      }
      expect(test.writes[0].body.linked_project_id).toBe(original.id);
      await release();
      expect(test.writes).toHaveLength(path === "retry" ? 2 : 1);
      if (path !== "receipt") expect(test.receiptReads).toEqual([]);
      expect(test.threads.get("new-pin")?.messages).toEqual([
        expect.objectContaining({
          text: "Original group comment",
          linked_project: expect.objectContaining({ project_id: original.id }),
        }),
      ]);
      const link = screen.queryByRole("group", pendingLink);
      if (edit === "none") {
        expect(link).toBeNull();
        expect(
          screen.queryByText("Your unsent draft is now a reply to this pin."),
        ).toBeNull();
        if (mobile)
          expect(test.store.getState().mobilePointSelection).toBeNull();
        else expect(field().value).toBe("");
        return;
      }

      await screen.findByText("Your unsent draft is now a reply to this pin.");
      expect(field().value).toBe(newerText);
      if (replacement) {
        expect(
          link,
          "the reattached project belongs to the newer draft",
        ).not.toBeNull();
        expect(within(link!).getByText(replacement.name)).toBeTruthy();
      } else {
        expect(link).toBeNull();
      }

      fireEvent.click(send());
      await waitFor(() =>
        expect(test.threads.get("new-pin")?.messages).toHaveLength(2),
      );
      expect(test.writes.at(-1)).toMatchObject({
        url: `${pinsUrl}/new-pin/thread`,
        body: { text: newerText },
      });
      expect(test.writes.at(-1)?.body.linked_project_id).toBe(replacement?.id);
    } finally {
      await release();
    }
  },
);

it.each([false, true])(
  "keeps the original and the edited attachments distinct after an absent receipt (mobile=%s)",
  async (mobile) => {
    identity.mobile = mobile;
    const test = setup({
      capture: true,
      captureMetadata: true,
      observeProject: true,
      observePins: true,
    });
    const restoreScreenshot = mockScreenshot();
    const input = () =>
      screen.getByRole<HTMLTextAreaElement>("textbox", {
        name: mobile ? "Comment text" : "Comment message",
      });
    function choose(name: string) {
      fireEvent.change(screen.getByLabelText("Choose comment files"), {
        target: {
          files: [new File([name], name, { type: "application/pdf" })],
        },
      });
    }
    try {
      if (!mobile) await screen.findByText("Scene marker pin-a");
      test.createGroup();
      fireEvent.change(input(), {
        target: { value: "Unconfirmed text and attachments" },
      });
      choose("original.pdf");
      await screen.findByRole("button", { name: "Remove original.pdf" });
      startScreenshot();
      await screen.findByLabelText("Annotation canvas");
      test.fail("unsent");
      fireEvent.click(send());
      const check = await screen.findByRole("button", {
        name: "Check original save",
      });
      fireEvent.keyDown(input(), { key: "Escape" });
      fireEvent.click(
        screen.getByRole("button", { name: "Remove original.pdf" }),
      );
      fireEvent.change(input(), {
        target: { value: "Edited text and attachments" },
      });
      choose("new.pdf");
      await screen.findByRole("button", { name: "Remove new.pdf" });
      if (!mobile) {
        vi.mocked(HTMLCanvasElement.prototype.toDataURL).mockReturnValue(
          "data:image/png;base64,BBBB",
        );
        startScreenshot();
        await screen.findByLabelText("Annotation canvas");
      }
      expect(send().disabled).toBe(true);
      fireEvent.click(check);
      await screen.findByText(/no saved comment was found/i);
      fireEvent.click(
        screen.getByRole("button", { name: "Continue with a new comment" }),
      );
      expect(
        screen
          .getByRole("link", { name: "Download original original.pdf" })
          .getAttribute("href"),
      ).toBe(`data:application/octet-stream;base64,${btoa("original.pdf")}`);
      expect(
        screen
          .getByRole("link", {
            name: "Download original comment-screenshot.png",
          })
          .getAttribute("href"),
      ).toBe("data:application/octet-stream;base64,AAAA");
      expect(screen.getByText("Draft files: new.pdf")).toBeTruthy();
      expect(test.writes).toHaveLength(1);
      test.createGroup(true);
      fireEvent.click(
        screen.getByRole("button", { name: "Restore newer draft here" }),
      );
      expect(input().value).toBe("Edited text and attachments");
      expect(
        screen.queryByRole("button", { name: "Remove original.pdf" }),
      ).toBeNull();
      expect(
        screen.getByRole("button", { name: "Remove new.pdf" }),
      ).toBeTruthy();
      expect(Boolean(screen.queryByLabelText("Annotation canvas"))).toBe(
        !mobile,
      );
      expect(test.writes).toHaveLength(1);
      fireEvent.click(send());
      await waitFor(() =>
        expect(test.threads.get("new-pin")?.pin.text).toBe(
          "Edited text and attachments",
        ),
      );
      expect(test.writes).toHaveLength(2);
      expect(test.writes[1].body).toMatchObject({
        scene_object_id: "instance-b",
        position: [6, 7, 8],
        file_attachments: [
          { filename: "new.pdf", content_base64: btoa("new.pdf") },
        ],
      });
      expect(test.writes[1].body.annotation?.png_base64).toBe(
        mobile ? undefined : "BBBB",
      );
    } finally {
      restoreScreenshot();
    }
  },
);

it.each(["retry", "first send"])(
  "independent review: a held successful group %s cannot hand newer edits to a deleted pin before the pin list catches up",
  async (kind) => {
    identity.mobile = kind === "first send";
    const test = setup({ observePins: true });
    const input = () =>
      screen.getByRole<HTMLTextAreaElement>("textbox", {
        name: identity.mobile ? "Comment text" : "Comment message",
      });
    const canCheck = () =>
      screen.getByRole("button", { name: "Check original save" });
    function attach(name: string) {
      fireEvent.change(screen.getByLabelText("Choose comment files"), {
        target: {
          files: [new File([name], name, { type: "application/pdf" })],
        },
      });
      return screen.findByRole("button", { name: `Remove ${name}` });
    }
    if (!identity.mobile) await screen.findByText("Scene marker pin-a");
    test.createGroup();
    fireEvent.change(input(), {
      target: { value: "Original submitted group note" },
    });
    await attach("original.pdf");
    if (kind === "retry") {
      test.fail("unsent");
      fireEvent.click(send());
      await screen.findByRole("button", { name: "Retry original comment" });
      fireEvent.change(input(), {
        target: { value: "Newer unsent group text" },
      });
      fireEvent.click(
        screen.getByRole("button", { name: "Remove original.pdf" }),
      );
      await attach("late.pdf");
    }
    const pins = test.delayPinRefresh();
    const outcome = test.holdReceipt();
    try {
      fireEvent.click(
        kind === "retry"
          ? screen.getByRole("button", { name: "Retry original comment" })
          : send(),
      );
      await waitFor(() =>
        expect(test.threads.get("new-pin")?.messages).toHaveLength(1),
      );
      if (identity.mobile)
        fireEvent.change(input(), {
          target: { value: "Newer unsent group text" },
        });
      const writes = kind === "retry" ? 2 : 1;
      expect(test.writes).toHaveLength(writes);
      if (kind === "retry")
        expect(test.writes[1].body).toEqual(test.writes[0].body);
      test.deletePin("new-pin");
      expect(getLatestObservedProjectRevision(projectId)).toBe(6);
      expect(getProjectRevision(projectId)).toBeLessThan(6);
      await outcome();
      await waitFor(() =>
        expect(screen.queryByText("Saving comment…")).toBeNull(),
      );
      const selection = identity.mobile
        ? test.store.getState().mobilePointSelection
        : readDesktopCommentSelection(test.store.getState());
      expect(selection?.kind).toBe("surface");
      expect(input().value).toBe("Newer unsent group text");
      if (identity.mobile) {
        fireEvent.click(
          screen.getByRole("button", { name: "Remove original.pdf" }),
        );
        await attach("late.pdf");
      }
      expect(
        screen.queryByRole("button", { name: "Retry original comment" }),
      ).toBeNull();
      fireEvent.click(canCheck());
      await screen.findByText(/no active pin was found for the saved comment/i);
      expect(test.receiptReads).toEqual([
        `${pinsUrl}/thread-receipts/${test.writes[0].body.client_message_id}`,
      ]);
      expect(send().disabled).toBe(true);
      fireEvent.click(
        screen.getByRole("button", { name: "Continue with a new comment" }),
      );
      expect(
        screen.getByText("Original submitted group note", { exact: true }),
      ).toBeTruthy();
      expect(
        screen
          .getByRole("link", { name: "Download original original.pdf" })
          .getAttribute("href"),
      ).toBe(`data:application/octet-stream;base64,${btoa("original.pdf")}`);
      expect(
        screen.getByText("Newer unsent group text", { exact: true }),
      ).toBeTruthy();
      expect(screen.getByText("Draft files: late.pdf")).toBeTruthy();
      expect(test.writes).toHaveLength(writes);
      expect(test.threads.has("new-pin")).toBe(false);
    } finally {
      await outcome();
      await pins();
    }
  },
);

it("keeps an unrelated composer while a stale successful group POST is rechecked at the current revision", async () => {
  const test = setup({ observePins: true });
  await screen.findByText("Scene marker pin-a");
  test.createGroup();
  type("Saved before another revision");
  const outcome = test.holdReceipt();
  const pins = test.delayPinRefresh();
  try {
    fireEvent.click(send());
    await waitFor(() =>
      expect(test.threads.get("new-pin")?.messages).toHaveLength(1),
    );
    test.open(pinB.id);
    await screen.findByText("Editor reply B");
    type("An unrelated reply that must stay here");
    test.replyFromAnotherEditor(pinA.id, "Other revision");
    await outcome();
    const check = await screen.findByRole("button", {
      name: "Check original save",
    });
    expect(field().value).toBe("An unrelated reply that must stay here");
    fireEvent.click(check);
    await screen.findByText("The original comment was saved.");
    expect(field().value).toBe("An unrelated reply that must stay here");
    expect(test.writes).toHaveLength(1);
    expect(test.threads.get("new-pin")?.messages).toHaveLength(1);
    fireEvent.click(send());
    await waitFor(() =>
      expect(test.threads.get(pinB.id)?.messages.at(-1)?.text).toBe(
        "An unrelated reply that must stay here",
      ),
    );
    expect(test.writes.map(({ url }) => url)).toEqual([
      `${pinsUrl}/thread`,
      `${pinsUrl}/pin-b/thread`,
    ]);
  } finally {
    await outcome();
    await pins();
  }
});

it("keeps this composer's later file as an unsent reply when the known-success key is rechecked and remains active", async () => {
  const test = setup({ observePins: true });
  await screen.findByText("Scene marker pin-a");
  test.createGroup();
  type("Already saved original");
  function choose(name: string) {
    fireEvent.change(screen.getByLabelText("Choose comment files"), {
      target: { files: [new File([name], name, { type: "application/pdf" })] },
    });
    return screen.findByRole("button", { name: `Remove ${name}` });
  }
  await choose("saved.pdf");
  const held = test.holdReceipt();
  fireEvent.click(send());
  await waitFor(() =>
    expect(test.threads.get("new-pin")?.messages).toHaveLength(1),
  );
  test.replyFromAnotherEditor(
    pinA.id,
    "A revision outside the original thread",
  );
  await held();
  const check = await screen.findByRole("button", {
    name: "Check original save",
  });
  type("Unsent reply after checking");
  await choose("later.pdf");
  fireEvent.click(check);
  await screen.findByText("Your unsent draft is now a reply to this pin.");
  expect(field().value).toBe("Unsent reply after checking");
  expect(screen.queryByRole("button", { name: "Remove saved.pdf" })).toBeNull();
  expect(screen.getByRole("button", { name: "Remove later.pdf" })).toBeTruthy();
  expect(test.receiptReads).toEqual([
    `${pinsUrl}/thread-receipts/${test.writes[0].body.client_message_id}`,
  ]);
  expect(test.writes).toHaveLength(1);
  expect(test.threads.get("new-pin")?.messages).toHaveLength(1);
  await waitFor(() => expect(send().disabled).toBe(false));
  fireEvent.click(send());
  await waitFor(() =>
    expect(test.threads.get("new-pin")?.messages).toHaveLength(2),
  );
  expect(test.writes[1].url).toBe(`${pinsUrl}/new-pin/thread`);
  expect(test.writes[1].body.file_attachments).toEqual([
    { filename: "later.pdf", content_base64: btoa("later.pdf") },
  ]);
});

it("hands off a current successful group POST when its own response advances the observed revision", async () => {
  const test = setup({ observePins: true });
  await screen.findByText("Scene marker pin-a");
  test.createGroup();
  type("Saved at the revision returned by this POST");
  const held = test.holdReceipt();
  fireEvent.click(send());
  await waitFor(() =>
    expect(test.threads.get("new-pin")?.messages).toHaveLength(1),
  );
  expect(getLatestObservedProjectRevision(projectId)).toBe(4);
  await held();
  await waitFor(() =>
    expect(readDesktopCommentSelection(test.store.getState())).toMatchObject({
      kind: "comment",
      id: "new-pin",
    }),
  );
  expect(getLatestObservedProjectRevision(projectId)).toBe(5);
  expect(test.receiptReads).toEqual([]);
  expect(test.writes).toHaveLength(1);
});

it("QUALITY: stale receipt cannot hand newer edits to a deleted pin; a fresh absent read keeps both drafts recoverable", async () => {
  const test = setup({ observePins: true });
  await screen.findByText("Scene marker pin-a");
  test.createGroup();
  type("Original group note");
  test.fail("network");
  fireEvent.click(send());
  const check = () =>
    screen.getByRole("button", { name: "Check original save" });
  await screen.findByRole("button", { name: "Check original save" });
  type("Newer unsent text");
  fireEvent.change(screen.getByLabelText("Choose comment files"), {
    target: {
      files: [new File(["late"], "late.pdf", { type: "application/pdf" })],
    },
  });
  await screen.findByRole("button", { name: "Remove late.pdf" });
  const release = test.holdReceipt();
  const pins = test.delayPinRefresh();
  fireEvent.click(check());
  await waitFor(() => expect(test.receiptReads).toHaveLength(1));
  test.deletePin("new-pin");
  try {
    expect(getLatestObservedProjectRevision(projectId)).toBe(6);
    await release();
    expect(
      screen.getByText(/the project changed while checking the original save/i),
    ).toBeTruthy();
    expect(readDesktopCommentSelection(test.store.getState())?.kind).toBe(
      "surface",
    );
    expect(field().value).toBe("Newer unsent text");
    expect(
      screen.getByRole("button", { name: "Remove late.pdf" }),
    ).toBeTruthy();
    expect(test.writes).toHaveLength(1);
    fireEvent.click(check());
    await screen.findByText(/no saved comment was found/i);
    expect(test.receiptReads).toEqual([
      test.receiptReads[0],
      test.receiptReads[0],
    ]);
    fireEvent.click(
      screen.getByRole("button", { name: "Continue with a new comment" }),
    );
    expect(
      screen.getByText("Original group note", { exact: true }),
    ).toBeTruthy();
    expect(screen.getByText("Newer unsent text", { exact: true })).toBeTruthy();
    expect(screen.getByText("Draft files: late.pdf")).toBeTruthy();
    expect(test.threads.has("new-pin")).toBe(false);
    expect(test.writes).toHaveLength(1);
  } finally {
    await pins();
  }
});

it("QUALITY: a fresh receipt after an unrelated revision confirms the same key without touching a different draft", async () => {
  const test = setup({ observePins: true });
  await screen.findByText("Scene marker pin-a");
  test.createGroup();
  type("Original group note");
  chooseAttachment("Link another project");
  fireEvent.click(await screen.findByRole("button", { name: "Reference one" }));
  test.fail("network");
  fireEvent.click(send());
  const check = () =>
    screen.getByRole("button", { name: "Check original save" });
  await screen.findByRole("button", { name: "Check original save" });
  const release = test.holdReceipt();
  const pins = test.delayPinRefresh();
  fireEvent.click(check());
  await waitFor(() => expect(test.receiptReads).toHaveLength(1));
  test.open(pinB.id);
  try {
    await screen.findByText("Editor reply B");
    type("Unrelated draft stays here");
    chooseAttachment("Link another project");
    fireEvent.click(
      await screen.findByRole("button", { name: "Reference one" }),
    );
    const catchUp = test.delayThread(pinB.id);
    test.replyFromAnotherEditor(pinA.id, "A different pin changes revision");
    try {
      await release();
      expect(check()).toBeTruthy();
      expect(field().value).toBe("Unrelated draft stays here");
      expect(send().disabled).toBe(true);
    } finally {
      await catchUp();
    }
    fireEvent.click(check());
    await screen.findByText(/the original comment was saved/i);
    expect(field().value).toBe("Unrelated draft stays here");
    expect(
      within(
        screen.getByRole("group", { name: "Pending project link" }),
      ).getByText("Reference one"),
    ).toBeTruthy();
    expect(test.writes).toHaveLength(1);
    expect(test.receiptReads).toEqual([
      test.receiptReads[0],
      test.receiptReads[0],
    ]);
    fireEvent.click(send());
    await screen.findByText("Unrelated draft stays here");
    expect(test.writes[1].url).toBe(`${pinsUrl}/pin-b/thread`);
    expect(test.writes[1].body.linked_project_id).toBe(linkedProjects[1].id);
  } finally {
    await pins();
  }
});

it("keeps a held absent group receipt inconclusive across a newer project event", async () => {
  const test = setup({ observePins: true });
  await screen.findByText("Scene marker pin-a");
  test.createGroup();
  type("Never reached the server");
  test.fail("unsent");
  fireEvent.click(send());
  const button = await screen.findByRole("button", {
    name: "Check original save",
  });
  const release = test.holdReceipt();
  fireEvent.click(button);
  await waitFor(() => expect(test.receiptReads).toHaveLength(1));
  test.replyFromAnotherEditor(
    pinB.id,
    "A revision arrives during the held 404",
  );
  await release();
  expect(screen.queryByText(/no saved comment was found/i)).toBeNull();
  expect(
    screen.getByText(/the project changed while checking the original save/i),
  ).toBeTruthy();
  expect(field().value).toBe("Never reached the server");
  fireEvent.click(button);
  await screen.findByText(/no saved comment was found/i);
  expect(test.receiptReads).toHaveLength(2);
  expect(test.writes).toHaveLength(1);
});

it("QUALITY: a cold group draft cannot dispatch after a same-mode graphics loss and fresh frame", async () => {
  const test = setup({ observeProject: true, observePins: true });
  await screen.findByText("Scene marker pin-a");
  test.createGroup();
  const selection = readDesktopCommentSelection(test.store.getState());
  const revision = getLatestObservedProjectRevision(projectId);
  const oldEpoch = test.store.getState().sceneWriteEpoch;
  expect(test.store.getState().pendingScenePreview).toBeNull();
  expect(test.store.getState().sceneReview).toBeNull();
  type("Draft from the old renderer");
  const resumeDispatch = test.holdDispatch();
  fireEvent.click(send());
  await waitFor(() => expect(send().disabled).toBe(true));
  test.groupRenderer.fail("vended context lost");
  test.groupRenderer.restore();
  test.presentGroupFrame();
  expect(readDesktopCommentSelection(test.store.getState())).toBe(selection);
  expect(getLatestObservedProjectRevision(projectId)).toBe(revision);
  expect(test.store.getState().sceneWriteEpoch).toBe(oldEpoch);
  await resumeDispatch();
  expect(test.writes).toHaveLength(0);
  await screen.findByText(/the scene changed. place a new comment/i);
  expect(field().value).toBe("Draft from the old renderer");
  fireEvent.click(closeComment());
  test.createGroup(true);
  type("Fresh pick after recovery");
  fireEvent.click(send());
  await waitFor(() =>
    expect(test.threads.get("new-pin")?.pin.text).toBe(
      "Fresh pick after recovery",
    ),
  );
  expect(test.writes.map(({ body }) => body.scene_object_id)).toEqual([
    "instance-b",
  ]);
});

it("QUALITY: an uncertain group retry cannot outlive a renderer replacement, but receipt checks can", async () => {
  const test = setup({ observeProject: true, observePins: true });
  await screen.findByText("Scene marker pin-a");
  test.createGroup();
  type("Original attempt on the replaced renderer");
  test.fail("unsent");
  fireEvent.click(send());
  const retry = await screen.findByRole("button", {
    name: "Retry original comment",
  });
  test.groupRenderer.connect(() => {});
  test.presentGroupFrame();
  fireEvent.click(retry);
  expect(test.writes).toHaveLength(1);
  expect(
    screen.queryByRole("button", { name: "Retry original comment" }),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Check original save" }));
  await screen.findByText(/no saved comment was found/i);
  expect(test.receiptReads).toEqual([
    `${pinsUrl}/thread-receipts/${test.writes[0].body.client_message_id}`,
  ]);
  fireEvent.click(
    screen.getByRole("button", { name: "Continue with a new comment" }),
  );
  test.createGroup(true);
  type("New valid group comment");
  fireEvent.click(send());
  await waitFor(() =>
    expect(test.threads.get("new-pin")?.pin.text).toBe(
      "New valid group comment",
    ),
  );
  expect(test.writes).toHaveLength(2);
  expect(test.writes[1].body.client_message_id).not.toBe(
    test.writes[0].body.client_message_id,
  );
});

it("does not retry a group contact after a proposal changes without advancing the project revision", async () => {
  const test = setup({ observeProject: true, observePins: true });
  await screen.findByText("Scene marker pin-a");
  test.createGroup();
  type("Never POST an old proposal contact again");
  test.fail("unsent");
  fireEvent.click(send());
  const retry = await screen.findByRole("button", {
    name: "Retry original comment",
  });
  const revision = getLatestObservedProjectRevision(projectId);
  test.changeGroupProposal();
  fireEvent.click(retry);
  expect(getLatestObservedProjectRevision(projectId)).toBe(revision);
  expect(test.writes).toHaveLength(1);
  expect(test.threads.has("new-pin")).toBe(false);
  expect(
    screen.queryByRole("button", { name: "Retry original comment" }),
  ).toBeNull();
  expect(
    screen.getByRole("button", { name: "Check original save" }),
  ).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Continue with a new comment" }),
  ).toBeTruthy();
});

it.each([false, true])(
  "keeps a different draft and unlocks Send when a delayed group receipt is confirmed (mobile=%s)",
  async (mobile) => {
    identity.mobile = mobile;
    const test = setup({ observeProject: true, observePins: true });
    const input = () =>
      screen.getByRole<HTMLTextAreaElement>("textbox", {
        name: mobile ? "Comment text" : "Comment message",
      });
    if (!mobile) await screen.findByText("Scene marker pin-a");
    test.createGroup();
    fireEvent.change(input(), {
      target: { value: "Saved at the original contact" },
    });
    test.fail("network");
    fireEvent.click(send());
    const check = await screen.findByRole("button", {
      name: "Check original save",
    });
    const release = test.holdReceipt();
    fireEvent.click(check);
    await waitFor(() => expect(test.receiptReads).toHaveLength(1));
    if (mobile) test.openMobile(pinB.id);
    else test.open(pinB.id);
    await screen.findByText("Editor reply B");
    fireEvent.change(input(), {
      target: { value: "Keep this unrelated newer reply" },
    });
    fireEvent.change(screen.getByLabelText("Choose comment files"), {
      target: {
        files: [
          new File(["unrelated"], "unrelated.pdf", { type: "application/pdf" }),
        ],
      },
    });
    await screen.findByRole("button", { name: "Remove unrelated.pdf" });
    expect(send().disabled).toBe(true);
    await release();
    await screen.findByText(/the original comment was saved/i);
    expect(input().value).toBe("Keep this unrelated newer reply");
    expect(test.writes).toHaveLength(1);
    fireEvent.click(send());
    await screen.findByText("Keep this unrelated newer reply");
    expect(test.writes.map(({ url }) => url)).toEqual([
      `${pinsUrl}/thread`,
      `${pinsUrl}/pin-b/thread`,
    ]);
    expect(test.writes[1].body.file_attachments).toEqual([
      { filename: "unrelated.pdf", content_base64: btoa("unrelated") },
    ]);
  },
);

it.each(["read only", "different editor"])(
  "does not apply a delayed group receipt after switching to %s",
  async (scope) => {
    const test = setup({ observeProject: true, observePins: true });
    await screen.findByText("Scene marker pin-a");
    test.createGroup();
    type("Original scope only");
    test.fail("network");
    fireEvent.click(send());
    const check = await screen.findByRole("button", {
      name: "Check original save",
    });
    const release = test.holdReceipt();
    fireEvent.click(check);
    await waitFor(() => expect(test.receiptReads).toHaveLength(1));
    if (scope === "read only") test.readOnly();
    else test.switchEditor("different-editor");
    await release();
    expect(screen.queryByText(/the original comment was saved/i)).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Continue with a new comment" }),
    ).toBeNull();
    expect(test.writes).toHaveLength(1);
  },
);

it("keeps a retired browser draft as recovery text without writing it again or blocking a new comment", async () => {
  const test = setup();
  test.create("original-browser-draft");
  type("Original browser note");
  test.fail("network");
  const release = test.delayWrite();
  fireEvent.click(send());
  await waitFor(() => expect(test.writes).toHaveLength(1));
  fireEvent.click(closeComment());
  await release();

  await screen.findByText(/check the thread.*saved/i);
  expect(
    screen.queryByRole("button", { name: "Retry original comment" }),
  ).toBeNull();
  test.create("replacement-browser-draft");
  type("Different browser note");
  expect(send().disabled).toBe(true);
  fireEvent.click(
    screen.getByRole("button", { name: "Continue with a new comment" }),
  );
  expect(field().value).toBe("Different browser note");
  expect(screen.getByText("Original browser note")).toBeTruthy();
  expect(send().disabled).toBe(false);
  expect(test.writes).toHaveLength(1);
  fireEvent.click(send());
  await screen.findByText("Different browser note");
  expect(test.writes.map(({ body }) => body.text)).toEqual([
    "Original browser note",
    "Different browser note",
  ]);
  expect(test.threads.get("new-pin")?.messages).toHaveLength(1);
  expect(screen.getByText("Original browser note")).toBeTruthy();
  test.switchEditor("different-editor");
  expect(screen.queryByText("Original browser note")).toBeNull();
});

it("keeps recovery text but never replays an After hit from a retired presentation", async () => {
  const test = setup();
  const { clear } = test.createPreview();
  type("Preview note with a lost response");
  test.fail("network");
  fireEvent.click(send());
  await screen.findByText(/check the thread.*saved/i);
  expect(test.writes[0].body).toMatchObject({
    position: [1, 2, 3],
    preview_hit: { proposal_id: "shared-proposal", revision: 3 },
  });
  expect(test.writes[0].body).not.toHaveProperty("scene_object_id");
  clear();
  fireEvent.click(
    screen.getByRole("button", { name: "Retry original comment" }),
  );
  expect(
    screen.queryByRole("button", { name: "Retry original comment" }),
  ).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: "Continue with a new comment" }),
  );
  expect(screen.getByText("Preview note with a lost response")).toBeTruthy();
  expect(test.writes).toHaveLength(1);
  expect(test.threads.get("new-pin")?.messages).toHaveLength(1);
  test.create();
  type("Fresh ordinary note");
  expect(send().disabled).toBe(false);
});

it("sends the ordinary placement composer to the clicked proposal from a foreign Before", async () => {
  const test = setup();
  test.createPreview({ foreignBefore: true });
  type("Foreign Before placement");
  expect(test.writes).toHaveLength(0);
  await act(async () => fireEvent.click(send()));
  expect(test.writes).toHaveLength(1);
  await screen.findByText("Foreign Before placement");
  expect(test.writes[0].body).toMatchObject({
    position: [1, 2, 3],
    preview_hit: { proposal_id: "shared-proposal", revision: 3 },
  });
  expect(test.writes[0].body).not.toHaveProperty("scene_object_id");
});

it.each(["before Send", "after Send"])(
  "blocks a frame retirement %s but accepts a fresh cast",
  async (timing) => {
    const test = setup();
    const preview = test.createPreview();
    type("Frame-bound text");
    await act(async () => {
      if (timing === "before Send") preview.invalidate();
      fireEvent.click(send());
      if (timing === "after Send") preview.invalidate();
      // The same presentation can draw before the queued mutation dispatches.
      if (timing === "after Send") preview.paint();
    });
    expect(test.writes).toHaveLength(0);
    await screen.findByRole("alert");
    expect(field().value).toBe("Frame-bound text");
    preview.paint();
    await act(async () => fireEvent.click(send()));
    expect(test.writes).toHaveLength(0);
    fireEvent.click(closeComment());
    preview.paint();
    preview.place();
    type("New frame-bound text");
    fireEvent.click(send());
    await screen.findByText("New frame-bound text");
    expect(test.writes).toHaveLength(1);
    expect(test.writes[0].body.text).toBe("New frame-bound text");
  },
);

it.each(["before Send", "before transport"])(
  "defers the exact preview draft during screenshot capture %s",
  async (timing) => {
    const test = setup();
    const preview = test.createPreview({ foreignBefore: true });
    type("Preview text through Screenshot");
    await act(async () => {
      if (timing === "before Send") preview.suspendCapture();
      fireEvent.click(send());
      if (timing === "before transport") preview.suspendCapture();
    });
    expect(test.writes).toHaveLength(0);
    expect(field().value).toBe("Preview text through Screenshot");
    preview.paint();
    await act(async () => fireEvent.click(send()));
    expect(test.writes).toHaveLength(1);
    expect(test.writes[0].body).toMatchObject({
      text: "Preview text through Screenshot",
      position: [1, 2, 3],
      preview_hit: { proposal_id: "shared-proposal", revision: 3 },
    });
  },
);

it("does not replay a lost preview Send after the same frame identity recovers", async () => {
  const test = setup();
  const preview = test.createPreview();
  type("Lost preview receipt");
  test.fail("network");
  fireEvent.click(send());
  await screen.findByText(/check the thread.*saved/i);
  expect(test.writes).toHaveLength(1);
  preview.suspendCapture();
  preview.invalidate();
  preview.paint();
  await act(async () =>
    fireEvent.click(
      screen.getByRole("button", { name: "Retry original comment" }),
    ),
  );
  expect(test.writes).toHaveLength(1);
  expect(
    screen.queryByRole("button", { name: "Retry original comment" }),
  ).toBeNull();
  await act(async () =>
    fireEvent.click(
      screen.getByRole("button", { name: "Continue with a new comment" }),
    ),
  );
  expect(screen.getByText("Lost preview receipt")).toBeTruthy();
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
  const release = test.delayWrite();
  fireEvent.click(send());
  await waitFor(() => expect(test.writes).toHaveLength(1));
  test.open(pinB.id);
  await screen.findByText("Editor reply B");
  type("New pin B reply");
  expect(send().disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Close comment" }));
  await release();
  await screen.findByRole("button", { name: "Retry original comment" });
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
    const test = setup({ observePins: true });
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
    await within(await screen.findByRole("list")).findByText(
      "New comment after deletion",
    );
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

it.each([
  { mobile: false, change: "attachment" },
  { mobile: true, change: "attachment" },
  { mobile: false, change: "same selection returned" },
  { mobile: true, change: "same selection returned" },
] as const)(
  "retires a queued ordinary Send after a same-turn $change (mobile=$mobile)",
  async ({ mobile, change }) => {
    identity.mobile = mobile;
    const test = setup();
    (mobile ? test.openMobile : test.open)(pinA.id);
    await screen.findByText("Editor reply A");
    const text = "Only the next explicit send is authorized";
    type(text);
    const originalField = field();
    const file = screen.getByLabelText("Choose comment files");
    const release = test.holdDispatch();
    act(() => {
      fireEvent.click(send());
      if (change === "attachment") {
        // The text and selection are unchanged. The file picker can report
        // a selection in the same turn before the pending render locks it.
        expect((file as HTMLInputElement).disabled).toBe(false);
        fireEvent.change(file, {
          target: {
            files: [new File(["new"], "new.pdf", { type: "application/pdf" })],
          },
        });
      } else {
        test.closeAndReturnToSameSelection(mobile);
      }
    });
    expect(field()).toBe(originalField);
    expect(field().value).toBe(text);
    expect(test.writes).toEqual([]);
    await release();
    expect(test.writes).toEqual([]);
    expect(
      test.client.getMutationCache().getAll().at(-1)?.state.error,
    ).toBeInstanceOf(CommentDispatchBlockedError);
    expect(
      screen.queryByRole("button", { name: "Retry original comment" }),
    ).toBeNull();
    if (change === "attachment")
      await screen.findByRole("button", { name: "Remove new.pdf" });
    await waitFor(() => expect(send().disabled).toBe(false));
    fireEvent.click(send());
    await screen.findByText(text);
    expect(test.writes).toHaveLength(1);
    expect(test.writes[0].body.file_attachments).toEqual(
      change === "attachment"
        ? [{ filename: "new.pdf", content_base64: "bmV3" }]
        : undefined,
    );
  },
);

it.each([
  { mobile: false, draft: "same mount" },
  { mobile: false, draft: "reopened" },
  { mobile: true, draft: "reopened" },
  { mobile: true, draft: "edited while pending" },
  { mobile: false, draft: "switched while pending" },
] as const)(
  "completes only the explicitly resubmitted linked draft ($draft, mobile=$mobile)",
  async ({ mobile, draft }) => {
    identity.mobile = mobile;
    const test = setup({ observeProject: true });
    const open = mobile ? test.openMobile : test.open;
    const text = "Resubmit this linked reply";
    async function enterReply(message: string, reference: string) {
      await waitFor(() => expect(field().disabled).toBe(false));
      type(message);
      chooseAttachment("Link another project");
      fireEvent.click(await screen.findByRole("button", { name: reference }));
    }

    open(pinA.id);
    await screen.findByText("Editor reply A");
    await enterReply(text, "Reference one");
    test.fail("stale");
    fireEvent.click(send());
    await screen.findByText(/review the latest data/i);
    expect(test.writes).toHaveLength(1);
    expect(test.threads.get(pinA.id)?.messages).toHaveLength(3);

    if (draft !== "same mount") {
      const originalField = field();
      fireEvent.click(
        screen.getByRole("button", {
          name: mobile ? /^Close$/ : /^Close comment$/,
        }),
      );
      open(pinA.id);
      expect(field()).not.toBe(originalField);
      expect(field().value).toBe("");
      await enterReply(text, "Reference one");
    }
    expect(test.writes).toHaveLength(1);
    const release = test.holdReceipt();
    fireEvent.click(send());
    await waitFor(() => expect(test.writes).toHaveLength(2));
    expect(test.writes.map(({ revision }) => revision)).toEqual(['"4"', '"5"']);
    expect(test.wireBodies[1]).toBe(test.wireBodies[0]);
    expect(test.writes[1].url).toBe(`${pinsUrl}/${pinA.id}/thread`);

    let remaining = "";
    let pendingLink: string | undefined;
    if (draft === "edited while pending") {
      remaining = ` ${text} `;
      pendingLink = "Reference one";
      type(remaining);
    }
    if (draft === "switched while pending") {
      remaining = "An independent reply";
      pendingLink = "Reference two";
      open(pinB.id);
      await screen.findByText("Editor reply B");
      await enterReply(remaining, pendingLink);
      fireEvent.change(screen.getByLabelText("Choose comment files"), {
        target: {
          files: [
            new File(["new bytes"], "newer.pdf", { type: "application/pdf" }),
          ],
        },
      });
      await screen.findByRole("button", { name: "Remove newer.pdf" });
    }
    await release();
    await waitFor(() => expect(send().disabled).toBe(!remaining));
    expect(field().value).toBe(remaining);
    const link = screen.queryByRole("group", { name: "Pending project link" });
    if (pendingLink) expect(within(link!).getByText(pendingLink)).toBeTruthy();
    else {
      expect(link).toBeNull();
      fireEvent.click(send());
    }
    if (draft === "switched while pending")
      expect(
        screen.getByRole("button", { name: "Remove newer.pdf" }),
      ).toBeTruthy();
    expect(test.threads.get(pinB.id)?.messages).toHaveLength(2);
    expect(
      test.threads
        .get(pinA.id)
        ?.messages.filter((entry) => entry.text === text),
    ).toEqual([
      expect.objectContaining({
        linked_project: expect.objectContaining({
          project_id: linkedProjects[1].id,
        }),
      }),
    ]);
    expect(test.writes).toHaveLength(2);
  },
);

it.each([false, true])(
  "keeps the same placement and request when explicitly resubmitting a stale first comment (mobile=%s)",
  async (mobile) => {
    identity.mobile = mobile;
    const test = setup({ observeProject: true });
    test.create();
    type("Resubmit this first comment");
    chooseAttachment("Link another project");
    fireEvent.click(
      await screen.findByRole("button", { name: "Reference one" }),
    );
    test.fail("stale");
    fireEvent.click(send());
    await screen.findByText(/review the latest data/i);
    expect(test.writes).toHaveLength(1);
    expect(test.threads.has("new-pin")).toBe(false);
    test.moveCamera(9);
    fireEvent.click(send());
    if (mobile)
      await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    else await waitFor(() => expect(field().value).toBe(""));
    expect(
      screen.queryByRole("group", { name: "Pending project link" }),
    ).toBeNull();
    expect(test.writes.map(({ revision }) => revision)).toEqual(['"4"', '"5"']);
    expect(test.wireBodies[1]).toBe(test.wireBodies[0]);
    expect(test.writes[1]).toMatchObject({
      url: `${pinsUrl}/thread`,
      body: { position: [3, 4, 5], scene_object_id: "instance-a" },
    });
    expect(test.threads.get("new-pin")?.messages).toHaveLength(1);
  },
);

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

function stubScreenshotRaster() {
  const arc = vi.fn();
  const clearRect = vi.fn();
  const noop = () => undefined;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    function (this: HTMLCanvasElement) {
      return {
        canvas: this,
        clearRect,
        drawImage: noop,
        save: noop,
        restore: noop,
        setTransform: noop,
        beginPath: noop,
        arc,
        fill: noop,
        moveTo: noop,
        lineTo: noop,
        stroke: noop,
      } as unknown as CanvasRenderingContext2D;
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
    "data:image/png;base64,AAAA",
  );
  return { arc, clearRect };
}

it("sends an unmarked screenshot only after entering a nonblank comment", async () => {
  stubScreenshotRaster();
  const test = setup({ capture: true });
  test.create();
  startScreenshot();
  await screen.findByLabelText("Annotation canvas");
  type("  ");
  expect(send().disabled).toBe(true);
  fireEvent.submit(send().form!);
  expect(test.writes).toEqual([]);
  type("  Screenshot without drawing  ");
  expect(send().disabled).toBe(false);
  fireEvent.click(send());
  await screen.findByRole("img", { name: "Scene annotation" });
  expect(test.writes[0].body).toMatchObject({
    text: "Screenshot without drawing",
    annotation: {
      version: 1,
      png_base64: "AAAA",
      css_width: 500,
      raster_width: 750,
      strokes: [],
    },
  });
});

it("does not change mouse stroke width when moving beyond the canvas edge", async () => {
  stubScreenshotRaster();
  const test = setup({ capture: true });
  test.create();
  type("Canvas edge");
  startScreenshot();
  const canvas =
    await screen.findByLabelText<HTMLCanvasElement>("Annotation canvas");
  vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 500, 300),
  );
  canvas.setPointerCapture = vi.fn();
  const mouse = {
    pointerId: 1,
    pointerType: "mouse",
    isPrimary: true,
    button: 0,
    clientY: 40,
  };
  for (const outside of [false, true]) {
    const down = new PointerEvent("pointerdown", {
      ...mouse,
      buttons: 1,
      clientX: 490,
      bubbles: true,
    });
    const edge = new PointerEvent("pointermove", {
      ...mouse,
      buttons: 1,
      clientX: 500,
      bubbles: true,
    });
    Object.defineProperty(down, "timeStamp", { value: 10 });
    Object.defineProperty(edge, "timeStamp", { value: 20 });
    fireEvent(canvas, down);
    fireEvent(canvas, edge);
    if (outside) {
      const move = new PointerEvent("pointermove", {
        ...mouse,
        buttons: 1,
        clientX: 900,
        bubbles: true,
      });
      Object.defineProperty(move, "timeStamp", { value: 21 });
      fireEvent(canvas, move);
    }
    fireEvent.pointerUp(canvas, {
      ...mouse,
      buttons: 0,
      clientX: outside ? 900 : 500,
    });
  }
  fireEvent.click(send());
  await waitFor(() => expect(test.writes).toHaveLength(1));
  const [control, outside] = test.writes[0].body.annotation?.strokes ?? [];
  expect(control.points).toEqual([
    [0.98, 0.133333],
    [1, 0.133333],
  ]);
  expect(outside).toEqual(control);
});

it("undoes and redoes whole strokes, then exports only the new drawing branch", async () => {
  const { arc, clearRect } = stubScreenshotRaster();
  const test = setup({ capture: true });
  test.create();
  type("Screenshot with drawing");
  startScreenshot();
  const canvas =
    await screen.findByLabelText<HTMLCanvasElement>("Annotation canvas");
  vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 500, 300),
  );
  canvas.setPointerCapture = vi.fn();
  const undo = screen.getByRole<HTMLButtonElement>("button", { name: "Undo" });
  const redo = screen.getByRole<HTMLButtonElement>("button", { name: "Redo" });
  const pointer = {
    isPrimary: true,
    button: 0,
    pointerId: 1,
    pointerType: "mouse",
  };
  const begin = (x: number) =>
    fireEvent.pointerDown(canvas, { ...pointer, clientX: x, clientY: 30 });
  const move = (x: number) =>
    fireEvent.pointerMove(canvas, { ...pointer, clientX: x, clientY: 60 });
  const finish = (x: number) =>
    fireEvent.pointerUp(canvas, { ...pointer, clientX: x, clientY: 90 });
  function expectPaintedStrokes(starts: number[]) {
    const points = arc.mock.calls.map(([x, y]) => [x, y]);
    // The painter also emits interpolated taper samples between input events.
    expect(points.filter(([, y]) => y === 30 || y === 60 || y === 90)).toEqual(
      starts.flatMap((x) => [
        [x, 30],
        [x + 25, 60],
        [x + 50, 90],
      ]),
    );
    for (const [x, y] of points) {
      expect(starts.some((start) => x >= start && x <= start + 50)).toBe(true);
      expect(y).toBeGreaterThanOrEqual(30);
      expect(y).toBeLessThanOrEqual(90);
    }
  }

  expect(undo.disabled).toBe(true);
  expect(redo.disabled).toBe(true);
  begin(50);
  move(75);
  expect(undo.disabled).toBe(true);
  expect(send().disabled).toBe(true);
  finish(100);
  expect(send().disabled).toBe(false);
  begin(150);
  move(175);
  finish(200);
  expect(undo.disabled).toBe(false);
  expect(redo.disabled).toBe(true);

  arc.mockClear();
  clearRect.mockClear();
  fireEvent.click(undo);
  expect(clearRect).toHaveBeenCalled();
  expectPaintedStrokes([50]);
  arc.mockClear();
  fireEvent.click(redo);
  expectPaintedStrokes([50, 150]);
  fireEvent.click(undo);
  expect(redo.disabled).toBe(false);
  begin(250);
  move(275);
  finish(300);
  expect(redo.disabled).toBe(true);

  arc.mockClear();
  fireEvent.click(send());
  expectPaintedStrokes([50, 250]);
  await waitFor(() => expect(test.writes).toHaveLength(1));
  expect(test.writes[0].body.annotation?.strokes).toMatchObject([
    {
      width_factors: [
        expect.any(Number),
        expect.any(Number),
        expect.any(Number),
      ],
      points: [
        [0.1, 0.1],
        [0.15, 0.2],
        [0.2, 0.3],
      ],
    },
    {
      width_factors: [
        expect.any(Number),
        expect.any(Number),
        expect.any(Number),
      ],
      points: [
        [0.5, 0.1],
        [0.55, 0.2],
        [0.6, 0.3],
      ],
    },
  ]);
});

it.each([false, true])(
  "opens the screenshot shortcut without Send and preserves drafts on close (mobile=%s)",
  async (mobile) => {
    identity.mobile = mobile;
    const test = setup({ capture: true });
    test.create();
    const screenshot = screen.getByRole<HTMLButtonElement>("button", {
      name: "Screenshot",
    });
    const close = () =>
      fireEvent.click(screen.getByRole("button", { name: "Close annotation" }));
    expect(screenshot.type).toBe("button");
    expect(screenshot.nextElementSibling).toBe(send());
    expect(screenshot.disabled).toBe(false);
    expect(send().disabled).toBe(true);
    screenshot.focus();
    fireEvent.click(screenshot);
    await screen.findByLabelText("Annotation canvas");
    expect(document.activeElement).toBe(field());
    expect(screenshot.disabled).toBe(true);
    close();
    expect(screen.queryByLabelText("Annotation canvas")).toBeNull();
    expect(screenshot.disabled).toBe(false);

    type("Draft stays open");
    fireEvent.change(screen.getByLabelText("Choose comment files"), {
      target: {
        files: [new File(["plan"], "plan.pdf", { type: "application/pdf" })],
      },
    });
    const file = await screen.findByRole("button", { name: "Remove plan.pdf" });
    chooseAttachment("Link another project");
    fireEvent.click(
      await screen.findByRole("button", { name: "Reference one" }),
    );
    const link = screen.getByRole("group", { name: "Pending project link" });
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Add attachment" }),
      ),
    );
    fireEvent.click(screenshot);
    await screen.findByLabelText("Annotation canvas");
    close();
    expect(screen.queryByLabelText("Annotation canvas")).toBeNull();
    expect(field().value).toBe("Draft stays open");
    expect(document.activeElement).toBe(field());
    expect(screen.getByRole("button", { name: "Remove plan.pdf" })).toBe(file);
    expect(within(link).getByText("Reference one")).toBeTruthy();
    expect(test.writes).toEqual([]);
  },
);

it("blocks a text-only fallback when the viewport cannot supply a frame", async () => {
  const test = setup();
  test.create();
  type("Draft with failed capture");
  startScreenshot();
  await screen.findByRole("alert");
  expect(send().disabled).toBe(true);
  fireEvent.submit(send().form!);
  expect(test.writes).toEqual([]);
  fireEvent.click(
    screen.getByRole("button", { name: "Cancel annotation capture" }),
  );
  expect(send().disabled).toBe(false);
  expect(field().value).toBe("Draft with failed capture");
});

it.each(["network", "stale"] as const)(
  "keeps PNG and UUID on a %s failure and shows only the private thumbnail on success",
  async (failure) => {
    const test = setup({ capture: true });
    // Simulate an earlier general-chat/scene mutation whose response will
    // suggest a different selection after the comment's drawing has started.
    const deferredSelection = test.captureDeferredObjectSelection();
    // The byte/pixel behavior is separately exercised in Chromium. These ports
    // let the real composer, mutation, and HTTP serialization run in happy-dom.
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      function (this: HTMLCanvasElement) {
        const noop = () => undefined;
        return {
          canvas: this,
          clearRect: noop,
          drawImage: noop,
          save: noop,
          restore: noop,
          setTransform: noop,
          beginPath: noop,
          arc: noop,
          fill: noop,
          moveTo: noop,
          lineTo: noop,
        } as unknown as CanvasRenderingContext2D;
      },
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      "data:image/png;base64,AAAA",
    );
    test.open(pinA.id);
    await screen.findByText("Editor reply A");
    type("Annotated reply");
    startScreenshot();
    const canvas = await screen.findByLabelText("Annotation canvas");
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(
      new DOMRect(10, 20, 500, 300),
    );
    canvas.setPointerCapture = vi.fn();
    fireEvent.pointerDown(canvas, {
      isPrimary: true,
      button: 0,
      pointerId: 1,
      clientX: 260,
      clientY: 95,
    });
    fireEvent.pointerUp(canvas, {
      isPrimary: true,
      pointerId: 1,
      clientX: 260,
      clientY: 95,
    });
    act(() => deferredSelection.trySelect("trajectory"));
    expect(screen.getByLabelText("Annotation canvas")).toBe(canvas);
    expect(field().value).toBe("Annotated reply");
    expect(send().disabled).toBe(false);
    test.fail(failure);
    fireEvent.click(send());
    await screen.findByRole("alert");
    expect(field().value).toBe("Annotated reply");
    expect(screen.getByLabelText("Annotation canvas")).toBe(canvas);
    expect(test.writes[0].body.annotation).toMatchObject({
      version: 1,
      png_base64: "AAAA",
      raster_width: 750,
      raster_height: 450,
      strokes: [{ points: [[0.5, 0.25]] }],
    });
    fireEvent.click(send());
    const thumb = await screen.findByRole("img", { name: "Scene annotation" });
    expect(thumb.getAttribute("src")).toMatch(/\/annotation\?thumbnail=true$/);
    await waitFor(() => expect(field().value).toBe(""));
    expect(test.writes[1].body).toEqual(test.writes[0].body);
    expect(test.writes[1].revision).toBe(failure === "stale" ? '"5"' : '"4"');
    expect(
      test.threads
        .get(pinA.id)
        ?.messages.filter(({ text }) => text === "Annotated reply"),
    ).toHaveLength(1);
    expect(screen.queryByLabelText("Annotation canvas")).toBeNull();
    test.readOnly();
    expect(screen.queryByRole("img", { name: "Scene annotation" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add attachment" })).toBeNull();
  },
);

it("fetches only the public transcript when opening a pin as a viewer", async () => {
  identity.canEdit = false;
  const test = setup({ publicReads: true });
  test.sceneControl.focus();
  test.open(pinA.id);
  await screen.findByText("Editor reply A");
  expect([...test.reads].sort()).toEqual([
    pinsUrl,
    `${pinsUrl}/${pinA.id}/public-thread`,
  ]);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Screenshot" })).toBeNull();
  expect(document.activeElement).toBe(test.sceneControl);
});

it("retains the first-note fallback against a backend without public thread reads", async () => {
  identity.canEdit = false;
  const test = setup();
  test.open(pinA.id);
  await waitFor(() =>
    expect(test.reads).toContain(`${pinsUrl}/${pinA.id}/public-thread`),
  );
  await waitFor(() =>
    expect(screen.queryByText("Loading comment thread…")).toBeNull(),
  );
  expect(screen.getByText("Note A")).toBeTruthy();
  expect(screen.queryByText("Editor reply A")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
});

it.each(["draft", "thread"] as const)(
  "keeps the soft desktop drawing edge outside the annotation canvas for a %s",
  async (kind) => {
    const test = setup({ capture: true });
    if (kind === "draft") test.create();
    else {
      test.open(pinA.id);
      await screen.findByText("Editor reply A");
    }
    type("Unsaved annotation");
    startScreenshot();
    const canvas = await screen.findByLabelText("Annotation canvas");
    const layer = canvas.closest("[data-scene-annotation]")!;
    const edge = layer.querySelector("[data-annotation-edge]")!;
    expect(edge.getAttribute("aria-hidden")).toBe("true");
    expect(edge.classList.contains("pointer-events-none")).toBe(true);
    expect(edge.classList.contains("shadow-[inset_0_0_12px_#ff3e8670]")).toBe(
      true,
    );
    expect(edge.parentElement).toBe(canvas.parentElement);
    expect(edge.contains(canvas)).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Close annotation" }));
    expect(document.querySelector("[data-annotation-edge]")).toBeNull();
    expect(field().value).toBe("Unsaved annotation");
    expect(test.writes).toEqual([]);
  },
);

it.each(["saved", "draft"] as const)(
  "consumes Escape for annotation mode before closing a %s comment",
  async (kind) => {
    const test = setup({ capture: true });
    if (kind === "saved") {
      test.open(pinA.id);
      await screen.findByText("Editor reply A");
    } else {
      test.selectObject("mesh");
      test.create();
    }
    const selected = test.store.getState().sceneInteraction.selectedTarget;
    type("Keep this draft on the first Escape");
    startScreenshot();
    await screen.findByLabelText("Annotation canvas");
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(screen.queryByLabelText("Annotation canvas")).toBeNull();
    expect(field().value).toBe("Keep this draft on the first Escape");
    expect(test.store.getState().sceneInteraction.selectedTarget).toBe(
      selected,
    );
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(test.store.getState().sceneInteraction.selectedTarget).toEqual(
      kind === "draft" ? selected : null,
    );
    expect(test.writes).toEqual([]);
  },
);

it("moves the same panel and composer between measured docks and remembers the chosen side across threads and drafts", async () => {
  const test = setup();
  const originalRect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (this.dataset.commentPanelSide === "left")
        return new DOMRect(12, 12, 300, 500);
      if (this.dataset.commentPanelSide === "right")
        return new DOMRect(688, 12, 300, 500);
      return originalRect.call(this);
    },
  );
  test.open(pinA.id);
  await screen.findByText("Editor reply A");
  const panel = screen.getByRole("complementary", { name: "Comment thread" });
  const input = field();
  const history = screen.getByLabelText("Comment history");
  history.scrollTop = 42;
  type("Unsent reply");
  const selected = test.store.getState().sceneInteraction.selectedTarget;
  expect(panel.getAttribute("data-comment-panel-side")).toBe("left");
  expect(screen.getByTestId("comment-frame-dock").textContent).toBe(
    "left,12,312",
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Move comment panel to right" }),
  );
  expect(panel.getAttribute("data-comment-panel-side")).toBe("right");
  expect(screen.getByTestId("comment-frame-dock").textContent).toBe(
    "right,688,988",
  );
  expect(screen.getByRole("complementary")).toBe(panel);
  expect(field()).toBe(input);
  expect(field().value).toBe("Unsent reply");
  expect(screen.getByLabelText("Comment history")).toBe(history);
  expect(history.scrollTop).toBe(42);
  expect(test.store.getState().sceneInteraction.selectedTarget).toBe(selected);
  fireEvent.click(
    screen.getByRole("button", { name: "Move comment panel to left" }),
  );
  expect(panel.getAttribute("data-comment-panel-side")).toBe("left");
  expect(screen.getByTestId("comment-frame-dock").textContent).toBe(
    "left,12,312",
  );
  expect(field().value).toBe("Unsent reply");
  fireEvent.click(
    screen.getByRole("button", { name: "Move comment panel to right" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Close comment" }));
  expect(screen.getByTestId("comment-frame-dock").textContent).toBe("");
  test.open(pinB.id);
  await screen.findByText("Editor reply B");
  expect(
    screen.getByRole("complementary").getAttribute("data-comment-panel-side"),
  ).toBe("right");
  test.create();
  expect(
    screen
      .getByRole("complementary", { name: "New comment" })
      .getAttribute("data-comment-panel-side"),
  ).toBe("right");
});

it.each(["left", "right"] as const)(
  "keeps the %s dock control keyboard-accessible without a visual tooltip",
  async (side) => {
    const test = setup({ capture: true });
    test.open(pinA.id);
    await screen.findByText("Editor reply A");
    const panel = screen.getByRole("complementary", { name: "Comment thread" });
    if (side === "right") {
      fireEvent.click(
        within(panel).getByRole("button", {
          name: "Move comment panel to right",
        }),
      );
    }
    const destination = side === "left" ? "right" : "left";
    const name = `Move comment panel to ${destination}`;
    const dock = within(panel).getByRole<HTMLButtonElement>("button", { name });
    expect(panel.getAttribute("data-comment-panel-side")).toBe(side);
    expect(dock.querySelector(`svg.lucide-panel-${destination}`)).toBeTruthy();
    expect(dock.closest("[title]")).toBeNull();
    expect(dock.querySelector("title, [title]")).toBeNull();

    function checkWithoutTooltip(state: string) {
      act(() => dock.blur());
      fireEvent.pointerEnter(dock);
      expect.soft(screen.queryByRole("tooltip"), `${state} hover`).toBeNull();
      fireEvent.pointerLeave(dock);
      const matches = dock.matches.bind(dock);
      const focusVisible = vi
        .spyOn(dock, "matches")
        .mockImplementation(
          (selector) => selector === ":focus-visible" || matches(selector),
        );
      act(() => dock.focus());
      focusVisible.mockRestore();
      expect(document.activeElement).toBe(dock);
      expect.soft(screen.queryByRole("tooltip"), `${state} focus`).toBeNull();
    }

    checkWithoutTooltip("unlocked");
    startScreenshot();
    await screen.findByLabelText("Annotation canvas");
    expect(dock.getAttribute("aria-disabled")).toBe("true");
    expect(dock.disabled).toBe(false);
    expect(dock.getAttribute("aria-description")).toBe(
      "Finish or cancel drawing before moving the panel",
    );
    checkWithoutTooltip("locked");
    // Native Enter/Space activation dispatches a click with detail zero.
    fireEvent.click(dock, { detail: 0 });
    expect(panel.getAttribute("data-comment-panel-side")).toBe(side);
    fireEvent.click(screen.getByRole("button", { name: "Close annotation" }));
    expect(dock.hasAttribute("aria-disabled")).toBe(false);
    expect(dock.hasAttribute("aria-description")).toBe(false);
    act(() => dock.focus());
    fireEvent.click(dock, { detail: 0 });
    expect(panel.getAttribute("data-comment-panel-side")).toBe(destination);
    expect(document.activeElement).toBe(dock);
    expect(test.writes).toEqual([]);
  },
);

it.each([false, true])(
  "keeps the captured marker and strokes visible until drawing ends (Always reframe=%s)",
  async (alwaysReframe) => {
    const gate = Promise.withResolvers<void>();
    const capturedX = 581;
    const rightDockLeft = 438;
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.dataset.commentPanelSide === "left")
          return new DOMRect(12, 12, 350, 560);
        if (this.dataset.commentPanelSide === "right")
          return new DOMRect(rightDockLeft, 12, 350, 560);
        return new DOMRect();
      });
    try {
      const test = setup({
        capture: true,
        captureGate: gate.promise,
        capturedMarkerX: capturedX / 800,
        alwaysReframe,
      });
      test.open(pinA.id);
      await screen.findByText("Editor reply A");
      const panel = screen.getByRole("complementary");
      const moveRight = screen.getByRole("button", {
        name: "Move comment panel to right",
      });
      const projectedX = () =>
        Number(screen.getByTestId("projected-preview-x").textContent);
      expect(projectedX()).toBeCloseTo(capturedX);
      expect(capturedX).toBeGreaterThan(rightDockLeft + 16);
      expect(capturedX).toBeGreaterThan(362 + 16);
      type("Draft drawing");
      startScreenshot();
      await screen.findByText("Capturing scene…");
      expect(moveRight.getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(moveRight);
      expect(screen.getByTestId("comment-frame-dock").textContent).toBe(
        "left,12,362",
      );
      expect(projectedX()).toBeCloseTo(capturedX);
      await act(async () => gate.resolve());
      const canvas =
        await screen.findByLabelText<HTMLCanvasElement>("Annotation canvas");
      const layer = canvas.closest("[data-scene-annotation]")!;
      const pixels = [...layer.querySelectorAll("canvas")].find(
        (node) => node !== canvas,
      );
      expect(pixels).toBeTruthy();
      expect(pixels).not.toBe(canvas);
      const marker = screen.getByText("Captured marker").parentElement!;
      expect(parseFloat(marker.style.left) * 8).toBeCloseTo(capturedX);
      Object.defineProperty(canvas, "getBoundingClientRect", {
        value: () => new DOMRect(0, 0, 500, 300),
        configurable: true,
      });
      canvas.setPointerCapture = vi.fn();
      fireEvent.pointerDown(canvas, {
        isPrimary: true,
        button: 0,
        pointerId: 1,
        clientX: 400,
        clientY: 150,
      });
      fireEvent.pointerUp(canvas, {
        isPrimary: true,
        button: 0,
        pointerId: 1,
        clientX: 400,
        clientY: 150,
      });
      expect(send().disabled).toBe(false);
      expect(moveRight.getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(moveRight);
      expect(panel.getAttribute("data-comment-panel-side")).toBe("left");
      expect(screen.getByTestId("comment-frame-dock").textContent).toBe(
        "left,12,362",
      );
      expect(projectedX()).toBeCloseTo(capturedX);
      expect(screen.getByText("Captured marker").parentElement).toBe(marker);
      expect(parseFloat(marker.style.left) * 8).toBeCloseTo(capturedX);
      expect(
        [...layer.querySelectorAll("canvas")].find((node) => node !== canvas),
      ).toBe(pixels);
      expect(screen.getByLabelText("Annotation canvas")).toBe(canvas);
      expect(
        screen
          .getByRole("button", { name: "Close annotation" })
          .parentElement?.classList.contains("right-3"),
      ).toBe(true);
      expect(field().value).toBe("Draft drawing");
      expect(send().disabled).toBe(false);
      expect(test.writes).toEqual([]);
      if (alwaysReframe) {
        vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
          function (this: HTMLCanvasElement) {
            const noop = () => undefined;
            return {
              canvas: this,
              clearRect: noop,
              drawImage: noop,
              save: noop,
              restore: noop,
              setTransform: noop,
              beginPath: noop,
              arc: noop,
              fill: noop,
              moveTo: noop,
              lineTo: noop,
            } as unknown as CanvasRenderingContext2D;
          },
        );
        vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
          "data:image/png;base64,AAAA",
        );
        fireEvent.click(send());
        await waitFor(() =>
          expect(screen.queryByLabelText("Annotation canvas")).toBeNull(),
        );
        expect(test.writes[0].body.annotation?.strokes).toMatchObject([
          { points: [[0.8, 0.5]] },
        ]);
      } else {
        fireEvent.click(
          screen.getByRole("button", { name: "Close annotation" }),
        );
        expect(screen.queryByLabelText("Annotation canvas")).toBeNull();
      }
      expect(moveRight.getAttribute("aria-disabled")).toBeNull();
      fireEvent.click(moveRight);
      expect(panel.getAttribute("data-comment-panel-side")).toBe("right");
      expect(screen.getByTestId("comment-frame-dock").textContent).toBe(
        "right,438,788",
      );
      expect(projectedX()).toBeLessThan(rightDockLeft - 16);
      expect(field().value).toBe(alwaysReframe ? "" : "Draft drawing");
    } finally {
      rect.mockRestore();
    }
  },
);

it("records the displayed desktop pose for each plain note and keeps the original view on a lost response", async () => {
  const test = setup({ captureMetadata: true });
  test.create();
  type("View A");
  test.fail("network");
  fireEvent.click(send());
  await screen.findByRole("alert");
  const original = test.writes[0].body;
  expect(original.scene_view).toMatchObject({
    css_width: 800,
    css_height: 600,
    raster_width: 1600,
    raster_height: 1200,
    ndc_depth: "minus_one_to_one",
    version: 1,
  });
  expect(original).not.toHaveProperty("annotation");
  test.moveCamera(5);
  fireEvent.click(send());
  await screen.findByText("View A");
  expect(test.writes[1].body).toEqual(original);
  test.moveCamera(8);
  type("View B");
  fireEvent.click(send());
  await screen.findByText("View B");
  const reply = test.writes[2].body;
  expect(reply.scene_view?.view_matrix).not.toEqual(
    original.scene_view?.view_matrix,
  );
  expect(reply).not.toHaveProperty("annotation");
});

it.each([false, true])(
  "never sends a stale paused camera contact with a refreshed project revision (retry=%s)",
  async (retry) => {
    const test = setup({ observeProject: true });
    test.cameraRenderer.connect(() => {});
    test.presentCameraFrame();
    test.createCameraContact();
    type("Stale camera placement");
    if (retry) {
      test.fail("unsent");
      fireEvent.click(send());
      await screen.findByRole("button", { name: "Retry original comment" });
      expect(test.writes).toHaveLength(1);
    }
    act(() =>
      rememberProjectRevision(
        projectId,
        getLatestObservedProjectRevision(projectId) + 1,
      ),
    );
    if (!retry) fireEvent.click(send());
    else {
      expect(
        screen.queryByRole("button", { name: "Retry original comment" }),
      ).toBeNull();
      expect(
        screen.getByRole("button", { name: "Check original save" }),
      ).toBeTruthy();
    }
    await waitFor(() => expect(test.writes).toHaveLength(retry ? 1 : 0));
    expect(test.threads.has("new-pin")).toBe(false);
  },
);

it.each(["send", "retry"])(
  "fences a queued ordinary paused-camera %s across graphics loss and a new draw at the same ETag",
  async (intent) => {
    const test = setup();
    test.cameraRenderer.connect(() => {});
    test.presentCameraFrame();
    test.createCameraContact();
    const selection = readDesktopCommentSelection(test.store.getState());
    const revision = getProjectRevision(projectId);
    const epoch = test.store.getState().sceneWriteEpoch;
    expect(test.store.getState().pendingScenePreview).toBeNull();
    type("Draft on the old renderer");
    let button = send();
    if (intent === "retry") {
      test.fail("unsent");
      fireEvent.click(button);
      button = await screen.findByRole("button", {
        name: "Retry original comment",
      });
    }
    const resumeDispatch = test.holdDispatch();
    fireEvent.click(button);
    await screen.findByText("Saving comment…");
    const priorWrites = intent === "retry" ? 1 : 0;
    expect(test.writes).toHaveLength(priorWrites);
    act(() => {
      test.cameraRenderer.fail("WebGL context lost");
      test.cameraRenderer.restore();
      test.presentCameraFrame();
    });
    expect(test.cameraRenderer.capturePresentedRenderer()?.()).toBe(true);
    expect(readDesktopCommentSelection(test.store.getState())).toBe(selection);
    expect(getProjectRevision(projectId)).toBe(revision);
    expect(test.store.getState().sceneWriteEpoch).toBe(epoch);
    await resumeDispatch();
    expect(test.writes).toHaveLength(priorWrites);
    expect(field().value).toBe("Draft on the old renderer");
    if (intent === "retry") {
      expect(
        screen.queryByRole("button", { name: "Retry original comment" }),
      ).toBeNull();
      fireEvent.click(
        screen.getByRole("button", { name: "Check original save" }),
      );
      await screen.findByText(/no saved comment was found/i);
      expect(test.receiptReads).toEqual([
        `${pinsUrl}/thread-receipts/${test.writes[0].body.client_message_id}`,
      ]);
      fireEvent.click(
        screen.getByRole("button", { name: "Continue with a new comment" }),
      );
    } else {
      fireEvent.click(closeComment());
    }
    test.createCameraContact(true);
    type("Fresh pick after recovery");
    fireEvent.click(send());
    await waitFor(() =>
      expect(test.threads.get("new-pin")?.pin).toMatchObject({
        scene_object_id: "instance-b",
        text: "Fresh pick after recovery",
      }),
    );
    expect(test.writes).toHaveLength(priorWrites + 1);
    expect(test.writes.at(-1)?.revision).toBe(`"${revision}"`);
  },
);

it.each(["lost", "lost then reread", "advanced", "advanced during settlement"])(
  "checks the exact committed ordinary desktop receipt by GET when the original ETag is %s",
  async (authority) => {
    const refreshedDuringSettlement =
      authority === "advanced during settlement";
    const test = setup({ observeProject: refreshedDuringSettlement });
    test.cameraRenderer.connect(() => {});
    test.presentCameraFrame();
    test.createCameraContact();
    const revision = getProjectRevision(projectId)!;
    type("Committed but the response was lost");
    test.fail("network");
    fireEvent.click(send());
    if (refreshedDuringSettlement) {
      await screen.findByRole("button", { name: "Check original save" });
      expect(getProjectRevision(projectId)).toBe(revision + 1);
    } else {
      await screen.findByRole("button", { name: "Retry original comment" });
      act(() => {
        if (authority === "advanced") {
          rememberProjectRevision(projectId, revision + 1);
        } else {
          forgetProjectRevision(projectId);
          if (authority === "lost then reread")
            rememberProjectRevision(projectId, revision);
        }
      });
    }
    expect(test.writes).toMatchObject([
      {
        url: `${pinsUrl}/thread`,
        revision: `"${revision}"`,
        sessionId: test.sessionId,
      },
    ]);
    expect(test.threads.get("new-pin")?.messages).toHaveLength(1);
    expect(
      screen.queryByRole("button", { name: "Retry original comment" }),
    ).toBeNull();
    // GET checks the exact key without a renderer; it must not revive the hit.
    act(() => test.cameraRenderer.fail("WebGL context lost"));
    fireEvent.click(
      screen.getByRole("button", { name: "Check original save" }),
    );
    await screen.findByText(
      /the original comment was saved. you can continue/i,
    );
    expect(test.receiptReads).toEqual([
      `${pinsUrl}/thread-receipts/${test.writes[0].body.client_message_id}`,
    ]);
    expect(test.writes).toHaveLength(1);
    expect(test.threads.get("new-pin")?.messages).toHaveLength(1);
  },
);
