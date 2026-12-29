import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { installPreviewPlacementTrace } from "./comment-after-send-witness.mjs";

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
