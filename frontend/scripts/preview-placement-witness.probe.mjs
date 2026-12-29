import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import {
  installAfterSettlement,
  installPreviewPlacementTrace,
} from "./comment-after-send-witness.mjs";
import {
  finishDiscoveryRoute,
  matchesDiscoveryHold,
  withResponseWaits,
} from "./preview-capture-network.mjs";

function fixture() {
  const window = new EventTarget();
  const nativeListen = window.addEventListener.bind(window);
  window.addEventListener = (type, fn, options) => {
    assert.equal(options.capture, true);
    assert.equal(options.passive, true);
    assert.ok(options.signal);
    nativeListen(type, fn, options);
  };
  const point = { x: 10, y: 20 };
  const expires = new AbortController();
  let tick = 0;
  runInNewContext(`(${installPreviewPlacementTrace})()`, {
    window,
    AbortController,
    AbortSignal: { any: AbortSignal.any, timeout: () => expires.signal },
    performance: { now: () => ++tick },
  });
  let state = {
    heldCommentAfter: null,
    pendingScenePreview: { etag: '"3"', rendered: true },
    desktopCommentDraft: null,
  };
  const calls = [];
  const changes = new Set();
  const forbidden = (name) => () => {
    calls.push(name);
    throw new Error(name);
  };
  const canvas = {
    isConnected: true,
    __reactFiber$test: {
      memoizedProps: {
        value: {
          getInitialState: () => state,
          getState: () => state,
          setState: forbidden("setState"),
          subscribe(fn) {
            changes.add(fn);
            return () => changes.delete(fn);
          },
          captureCommentSurface: forbidden("captureCommentSurface"),
          readCommentPreviewHit: forbidden("readCommentPreviewHit"),
          captureHit: forbidden("captureHit"),
          events: { subscribe: forbidden("surface events") },
        },
      },
    },
  };
  const { arm, collect } = window.previewPlacementTrace;
  const dispatch = (
    type,
    { target = canvas, trusted = true, ...init } = {},
  ) => {
    const event = Object.assign(new Event(type, { cancelable: true }), {
      clientX: point.x,
      clientY: point.y,
      ctrlKey: true,
      button: 0,
      isPrimary: true,
      pointerId: 7,
      ...init,
    });
    Object.defineProperties(event, {
      target: { value: target },
      isTrusted: { value: trusted },
    });
    assert.equal(window.dispatchEvent(event), true);
    assert.equal(event.defaultPrevented, false);
  };
  return {
    calls,
    changes,
    dispatch,
    expire: () => expires.abort(),
    listen: nativeListen,
    arm: (index) => arm(index, canvas, point, "fixture-proposal-object"),
    collect: () => JSON.parse(JSON.stringify(collect())),
    update(patch) {
      const previous = state;
      state = { ...state, ...patch };
      changes.forEach((fn) => fn(state, previous));
    },
  };
}

test("keeps first held DOM evidence separate from later recovery; does not decide a native miss", () => {
  const f = fixture();
  f.update({ heldCommentAfter: {} });
  f.arm(0);
  let delivered = 0;
  f.listen("pointerdown", () => delivered++);
  f.dispatch("pointerdown", { trusted: false });
  f.dispatch("pointerdown", { clientX: 123 });
  f.dispatch("pointerdown");
  f.dispatch("pointerup", { pointerId: 8 });
  f.dispatch("pointerup");
  f.update({ heldCommentAfter: null });
  const [trace] = f.collect();
  assert.equal(delivered, 3);
  assert.equal(trace.boundary, "dom-and-store-only");
  assert.equal(trace.storeObserved, true);
  assert.equal(trace.ended, "collection");
  assert.deepEqual(
    trace.pointer.map(({ type }) => type),
    ["pointerdown", "pointerup"],
  );
  assert.ok(
    trace.pointer.every(
      (p) => p.canvasTarget && p.state.held && p.state.draft === null,
    ),
  );
  assert.deepEqual(
    trace.transitions.map(({ held, draft }) => [held, draft]),
    [[false, null]],
  );
  assert.ok(trace.pointer[1].at < trace.transitions[0].at);
  assert.ok(!("surface" in trace) && !("denial" in trace));
  assert.deepEqual(f.calls, []);
  assert.equal(f.changes.size, 0);
});

test("observes the first matching committed proposal draft without borrowing from the next gesture", () => {
  const f = fixture();
  f.arm(0);
  f.dispatch("pointerdown");
  // Model downstream commit on the actual observed release, not a later sample.
  f.listen(
    "pointerup",
    () =>
      f.update({
        desktopCommentDraft: {
          kind: "surface",
          hit: { preview: { placementId: "fixture-proposal-object" } },
        },
      }),
    { once: true },
  );
  f.dispatch("pointerup");
  f.update({ desktopCommentDraft: null });
  f.dispatch("pointerdown", { ctrlKey: false });
  assert.equal(f.changes.size, 0);
  f.update({ desktopCommentDraft: { kind: "surface", hit: {} } });
  f.arm(1);
  const overlay = {};
  f.dispatch("pointerdown", { target: overlay });
  f.dispatch("pointercancel", { target: overlay });
  const [first, second] = f.collect();
  assert.deepEqual(
    first.transitions.map(({ draft, proposalDraft }) => [draft, proposalDraft]),
    [
      ["surface", true],
      [null, false],
    ],
  );
  assert.ok(first.pointer[1].at < first.transitions[0].at);
  assert.equal(first.ended, "next-pointerdown");
  assert.equal(second.pointer[0].canvasTarget, false);
  assert.equal(second.pointer[1].type, "pointercancel");
  assert.equal(second.pointer[0].state.proposalDraft, false);
  assert.deepEqual(second.transitions, []);
  assert.deepEqual(f.calls, []);
});

test("bounds transitions and releases the subscription even without teardown collection", () => {
  const f = fixture();
  f.arm(0);
  f.dispatch("pointerdown");
  for (let i = 0; i < 16; i++)
    f.update({ heldCommentAfter: i % 2 ? null : {} });
  f.expire();
  assert.equal(f.changes.size, 0);
  f.dispatch("pointerup");
  const [trace] = f.collect();
  assert.equal(trace.transitions.length, 12);
  assert.equal(trace.transitions[0].held, true);
  assert.equal(trace.transitionsTruncated, true);
  assert.equal(trace.ended, "expired");
  assert.equal(trace.pointer.length, 1);
  assert.deepEqual(f.calls, []);
});

test("placement uses app-consumed discovery and a fresh successor, not a detached response body", async () => {
  const origin = "http://127.0.0.1";
  const discovery = "/api/v1/projects/project/comment-scene-diffs";
  const expected = {
    project: "project",
    revision: 4,
    peers: ["source", "saved-pin"],
    proposal: "proposal",
    proposalRevision: 1,
    object: "object",
  };
  const body = {
    scene_revision: 4,
    proposals: [
      {
        proposal_id: "proposal",
        revision: 1,
        pin_ids: expected.peers,
        operations: [
          {
            op: "create_model",
            data: { asset: { asset_id: "a", file_id: "f" } },
          },
        ],
      },
    ],
  };
  class Canvas {
    isConnected = true;
    // Both presentations can show the same green mesh. Visibility cannot
    // distinguish the display-only bridge from the new ordinary graph.
    checkVisibility = () => true;
    closest = () => null;
  }
  class BrowserResponse extends Response {
    static json(data) {
      return new BrowserResponse(JSON.stringify(data));
    }
  }
  const canvas = new Canvas();
  const requests = [];
  const window = {
    fetch() {
      const request = Promise.withResolvers();
      requests.push(request);
      return request.promise;
    },
  };
  runInNewContext(
    `(${installAfterSettlement})({ discovery, placement: true })`,
    {
      window,
      discovery,
      URL,
      location: new URL(origin),
      Response: BrowserResponse,
      HTMLCanvasElement: Canvas,
      performance,
    },
  );
  const state = {
    heldCommentAfter: {},
    pendingScenePreview: null,
    playback: { playing: false },
    camera: { cameraMode: "orbit" },
    tool: { activeTool: null },
  };
  let sequence = 10;
  const capture = {
    connection: {},
    rendererGeneration: 1,
    readFrame: () => ({ sequence }),
  };
  const providers = (value, outer) => ({
    memoizedProps: { value },
    return: outer,
  });
  canvas.__reactFiber$test = providers(
    { orbitCamera: { current: { get: () => ({}) } }, frameCapture: capture },
    providers({ getState: () => state, getInitialState: () => state }),
  );
  const presentation = {
    commentSurfaces: new Map([
      ["object", { proposalId: "proposal", revision: 1 }],
    ]),
  };
  let currentInputs = true;
  const frameProps = {
    after: presentation,
    readOrdinaryCommentScope() {
      throw new Error("must not acquire camera scope");
    },
    canCopyAdmittedComparison: (side) => currentInputs && side === presentation,
    trajectory: { project_id: "project", revision: 3 },
    readOnlyReview: false,
    captureOnly: false,
  };
  const branch = [
    frameProps,
    {
      value: {
        reportPresentationBounds() {},
        reviewAfter: presentation,
        interactive: true,
        canEdit: true,
      },
    },
    {
      canonicalGeometry() {},
      interactionDisabled: false,
      previewCommentSurfaces: true,
      boundsSource: presentation,
    },
  ].reduceRight((child, memoizedProps) => ({ child, memoizedProps }), null);
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__.onCommitFiberRoot(1, {
    current: branch,
    containerInfo: { getState: () => ({ gl: { domElement: canvas } }) },
  });
  const producer = new AbortController();
  const read = (signal, url = discovery) =>
    window.fetch(url, { signal }).then((response) => response.json());
  const inspect = (successor) =>
    window.afterSettlement.inspectPlacement(canvas, expected, successor);
  // Replay the old Playwright predicate with the hosted CDP fault. The page
  // and its own Fetch Response can still consume the same successful GET.
  const page = new EventEmitter();
  const unavailable = new Error(
    "Network.getResponseBody: No data found for resource with given identifier",
  );
  const oldWait = assert.rejects(
    withResponseWaits(
      page,
      [
        [
          "the post-Send discovery",
          async (response) =>
            new URL(response.url()).pathname === discovery &&
            response.request().method() === "GET" &&
            response.ok() &&
            (await response.json()).scene_revision === expected.revision,
        ],
      ],
      () => {},
    ),
    (error) => error === unavailable,
  );
  const first = read(producer.signal);
  assert.equal(inspect().sample.held, true);
  requests[0].resolve(BrowserResponse.json(body));
  assert.deepEqual(await first, body);
  page.emit("response", {
    url: () => `${origin}${discovery}`,
    request: () => ({ method: () => "GET" }),
    ok: () => true,
    json: async () => {
      throw unavailable;
    },
  });
  await oldWait;
  state.heldCommentAfter = null;
  state.pendingScenePreview = {
    etag: '"4"',
    presentation,
    status: new Map(
      expected.peers.map((pin) => [pin, { state: "included", revision: 1 }]),
    ),
    rendered: false,
  };
  // Neither matching store revision nor a draw from the old canonical camera.
  sequence++;
  assert.match(inspect().reason, /matching ordinary native frame/);
  frameProps.trajectory.revision = 4;
  assert.match(inspect().reason, /no live same-producer/);
  async function consumeFile(signal) {
    const file = read(signal, "/api/v1/library/a");
    requests.at(-1).resolve(
      BrowserResponse.json({
        id: "a",
        status: "ready",
        files: [{ id: "f", format: "glb", download_url: "/a" }],
      }),
    );
    await file;
  }
  await consumeFile(producer.signal);
  const confirmation = window.fetch(discovery, { signal: producer.signal });
  requests[2].resolve(BrowserResponse.json(body));
  const appResponse = await confirmation;
  assert.match(inspect().reason, /no live same-producer/);
  assert.deepEqual(await appResponse.json(), body);
  assert.match(inspect().reason, /fresh native frame/);
  sequence++;
  const { ready: successor } = inspect();
  assert.equal(successor.confirmation.second, 2);
  assert.equal(state.pendingScenePreview.rendered, false);

  const gate = { revision: 4, afterRequestId: 7, identity: successor.identity };
  // Same body is not enough: even the confirming request was before arm.
  for (const id of [6, 7])
    assert.equal(matchesDiscoveryHold(gate, id, body), false);
  assert.equal(
    matchesDiscoveryHold(gate, 8, { ...body, proposals: [] }),
    false,
  );
  const duplicate = new AbortController();
  producer.abort();
  let delivered = false;
  const later = read(duplicate.signal).then((value) => {
    delivered = true;
    return value;
  });
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  const routing = finishDiscoveryRoute(
    {
      fetch: async () => ({
        ok: () => true,
        json: () => structuredClone(body),
      }),
      abort: () => assert.fail("duplicate was aborted"),
      fulfill: async ({ response }) =>
        requests[3].resolve(BrowserResponse.json(await response.json())),
    },
    duplicate.signal,
    async (response) => {
      assert.ok(matchesDiscoveryHold(gate, 8, await response.json()));
      held.resolve();
      await release.promise;
    },
  );
  try {
    await Promise.race([held.promise, routing]);
    assert.equal(delivered, false);
    assert.match(inspect().reason, /no live same-producer/);
    assert.match(inspect(successor).reason, /fresh native frame/);
    sequence++;
    assert.equal(inspect(successor).ready.sequence, sequence);
    assert.equal(delivered, false);
    currentInputs = false;
    assert.match(inspect(successor).reason, /matching ordinary native frame/);
  } finally {
    release.resolve();
    await routing;
  }
  assert.deepEqual(await later, body);

  // Identical consumed bytes must not splice a second producer's first GET
  // onto the duplicate's completed discovery and Library read.
  currentInputs = true;
  await consumeFile(duplicate.signal);
  const other = new AbortController();
  const foreign = read(other.signal);
  requests.at(-1).resolve(BrowserResponse.json(body));
  assert.deepEqual(await foreign, body);
  sequence++;
  assert.match(inspect().reason, /no live same-producer/);

  // Nor may an aborted producer publish from a late same-body parse, even
  // though its own Library read and confirmation headers finished in order.
  await consumeFile(other.signal);
  const pulling = Promise.withResolvers();
  let stream;
  const pendingBody = new ReadableStream(
    {
      start(controller) {
        stream = controller;
      },
      pull: () => pulling.resolve(),
    },
    { highWaterMark: 0 },
  );
  const canceledRead = read(other.signal);
  requests.at(-1).resolve(new BrowserResponse(pendingBody));
  await pulling.promise;
  assert.match(inspect().reason, /no live same-producer/);
  other.abort();
  stream.enqueue(new TextEncoder().encode(JSON.stringify(body)));
  stream.close();
  assert.deepEqual(await canceledRead, body);
  sequence++;
  assert.match(inspect().reason, /no live same-producer/);
});
