import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { installAfterSettlement } from "./comment-after-send-witness.mjs";

function fixture() {
  class Canvas {}
  class Response {
    status = 200;
    constructor(body) {
      this.body = body;
    }
    async json() {
      return this.body;
    }
  }
  const canvas = new Canvas();
  canvas.isConnected = true;
  const window = new EventTarget();
  const discovery = "/discovery";
  window.fetch = async (url) =>
    new Response(
      url === discovery
        ? {
            scene_revision: 3,
            proposals: [
              {
                operations: [
                  {
                    op: "create_model",
                    data: { asset: { asset_id: "asset", file_id: "file" } },
                  },
                ],
              },
            ],
          }
        : {
            id: "asset",
            status: "ready",
            files: [{ id: "file", format: "glb", download_url: "/mesh" }],
          },
    );
  const document = { elementFromPoint: () => canvas };
  runInNewContext(
    `(${installAfterSettlement})({ discovery, placement: true })`,
    {
      window,
      AbortController,
      HTMLCanvasElement: Canvas,
      discovery,
      document,
      Response,
      URL,
      location: new URL("http://127.0.0.1"),
      performance,
    },
  );
  const presentation = {};
  const state = {
    heldCommentAfter: null,
    commentSurfaceEpoch: 5,
    pendingScenePreview: {
      presentation,
      etag: '"3"',
      rendered: true,
      pairedCommentCamera: { revision: 3 },
    },
    tool: { activeTool: "comment" },
  };
  const subscriptions = new Map();
  const changes = new Set();
  const events = {
    subscribe(type, fn) {
      subscriptions.set(type, fn);
      return () => subscriptions.delete(type);
    },
  };
  let sequence = 9;
  const point = { x: 10, y: 20 };
  const object = "triangle";
  const frameCapture = {
    readFrame: () => ({ sequence }),
    rendererGeneration: 2,
  };
  function fiber(values) {
    return values.reduceRight(
      (parent, value) => ({ memoizedProps: { value }, return: parent }),
      null,
    );
  }
  canvas.__reactFiber$test = fiber([
    {
      getState: () => state,
      getInitialState: () => state,
      subscribe(fn) {
        changes.add(fn);
        return () => changes.delete(fn);
      },
    },
    { frameCapture, orbitCamera: {}, events },
    { captureCommentSurface: () => () => !state.heldCommentAfter },
  ]);
  const models = {
    boundsSource: presentation,
    interactionDisabled: false,
    canonicalGeometry: () => assert.fail("observer must not call pick guards"),
    previewCommentSurfaces: new Map([[object, {}]]),
  };
  const current = {
    memoizedProps: {
      readOrdinaryCommentScope: () =>
        assert.fail("observer must not invoke capture"),
      after: presentation,
      readOnlyReview: false,
    },
    child: {
      memoizedProps: {
        value: {
          reportPresentationBounds: () =>
            assert.fail("observer must not update renderer"),
          reviewAfter: presentation,
        },
      },
      child: { memoizedProps: models },
    },
  };
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__.onCommitFiberRoot(1, {
    current,
    containerInfo: { getState: () => ({ gl: { domElement: canvas } }) },
  });
  function pointer(type, hit, native = {}) {
    const event = Object.assign(new Event(type, { cancelable: true }), {
      clientX: point.x,
      clientY: point.y,
      ctrlKey: true,
      button: 0,
      isPrimary: true,
      ...native,
    });
    Object.defineProperty(event, "target", { value: canvas });
    assert.equal(
      window.dispatchEvent(event),
      true,
      "dutifully forwards the event",
    );
    if (hit)
      subscriptions.get(
        type === "pointerdown" ? "surfacePointerDown" : "surfacePointerUp",
      )?.({
        event: { nativeEvent: event },
        hit: {
          commentPreview: { placementId: object, presentation },
          groupCommentPlacement: {},
        },
      });
  }
  return {
    state,
    models,
    window,
    subscriptions,
    pointer,
    discovery,
    changes,
    update(patch) {
      const previous = { ...state };
      Object.assign(state, patch);
      changes.forEach((fn) => fn(state, previous));
    },
    watch: () => window.afterSettlement.watchPlacement(canvas, point, object),
    nextFrame: () => sequence++,
  };
}

const plain = (value) => JSON.parse(JSON.stringify(value));

test("captures the held refusal before a later ordinary frame, without swallowing input", () => {
  const f = fixture();
  f.state.heldCommentAfter = f.state.pendingScenePreview.presentation;
  f.models.interactionDisabled = true;
  const finish = f.watch();
  f.pointer("pointerdown", false, { clientX: 123 }); // unrelated input
  f.pointer("pointerdown", false);
  f.pointer("pointerup", false);
  f.update({ heldCommentAfter: null });
  f.models.interactionDisabled = false;
  f.nextFrame();
  const trace = plain(finish());
  assert.deepEqual(
    trace.pointer.map((p) => p.type),
    ["pointerdown", "pointerup"],
  );
  assert.ok(trace.pointer.every((p) => p.held === p.preview && !p.placement));
  assert.ok(
    trace.pointer.every((p) => p.draw.pickDisabled && p.sequence === 9),
  );
  assert.deepEqual(trace.surface, []);
  assert.deepEqual(
    trace.transitions.map((change) => change.held),
    [null],
  );
  assert.equal(trace.result.sequence, 10);
  assert.equal(trace.result.placement, true);
  assert.equal(trace.result.draft, null);
  assert.equal(f.subscriptions.size, 0);
  assert.equal(f.changes.size, 0);
  f.pointer("pointerdown", true);
  assert.equal(trace.pointer.length, 2);
});

test("separates ordinary contact from a pending same-revision renewal and records no replay", async () => {
  const f = fixture();
  const signal = AbortSignal.timeout(1000);
  const fetch = async (url, signal) =>
    (await f.window.fetch(url, { signal })).json();
  await fetch(f.discovery, signal);
  await fetch("/api/v1/library/asset", signal);
  await fetch(f.discovery, signal);
  const finish = f.watch();
  f.pointer("pointerdown", true);
  await fetch(f.discovery, new AbortController().signal);
  f.pointer("pointerup", true);
  f.update({ desktopCommentDraft: { kind: "surface" } });
  const trace = plain(finish());
  const [down, up] = trace.pointer;
  assert.ok(
    down.draw.aligned && down.draw.proposalSurface && down.acknowledged,
  );
  assert.equal(down.discovery.confirmation.revision, 3);
  assert.notEqual(up.discovery.generation, down.discovery.generation);
  assert.equal(up.discovery.confirmation, undefined);
  assert.equal(up.discovery.attempts.length, 1);
  assert.equal(down.preview, up.preview);
  assert.ok(!down.held && !up.held && down.placement && up.placement);
  assert.deepEqual(
    trace.surface.map((p) => p.phase),
    ["pointerdown", "pointerup"],
  );
  assert.ok(trace.surface.every((p) => p.proposalHit && p.nativeLease));
  assert.deepEqual(
    trace.transitions.map((change) => change.draft),
    ["surface"],
  );
  assert.equal(trace.result.draft, "surface");
});
