import assert from "node:assert/strict";

// Own the response by its scoped revision, not the Send active when the
// request started. Watch the route from enrollment, including before arm.
export function discoveryGates(initialRevision, count) {
  const gates = new Map();
  const requests = new WeakMap();
  let next = initialRevision + 1;
  let closed = false;

  function arm(revision) {
    assert.equal(revision, next++);
    const held = Promise.withResolvers();
    const gate = {
      held: held.promise,
      data: undefined,
      matches: 0,
      cancelled: 0,
      opened: false,
      pending: new Set(),
      release() {
        gate.opened = true;
        for (const finish of gate.pending) finish(!closed);
      },
    };
    gates.set(revision, { gate, held });
    return gate;
  }

  function enroll(request) {
    const entry = {};
    requests.set(request, entry);
    return entry;
  }

  function cancel(request) {
    const entry = requests.get(request);
    if (!entry || entry.failed) return;
    entry.failed = true;
    if (entry.gate) entry.gate.cancelled++;
    entry.finish?.(false);
  }

  async function admit(entry, response) {
    if (closed || entry.failed) return false;
    // This scoped reader is no-store and has no validator. A bare 304
    // supplies neither a scoped revision nor a usable confirmation body.
    assert.equal(
      response.status(),
      200,
      "Expected non-cacheable discovery JSON",
    );
    const data = await response.json();
    if (closed || entry.failed) return false;
    const revision = data.scene_revision;
    assert.ok(
      Number.isSafeInteger(revision) &&
        revision >= initialRevision &&
        revision <= initialRevision + count,
      `Unexpected scoped discovery revision ${revision}`,
    );
    if (revision === initialRevision) return true;
    const owner = gates.get(revision);
    assert.ok(
      owner,
      `Discovery revision ${revision} arrived before its Send was armed`,
    );
    const { gate, held } = owner;
    entry.gate = gate;
    gate.matches++;
    if (gate.data) assert.deepEqual(data, gate.data);
    else gate.data = data;
    if (gate.opened) return true;
    return new Promise((resolve) => {
      const finish = (deliver) => {
        gate.pending.delete(finish);
        entry.finish = undefined;
        resolve(deliver);
      };
      entry.finish = finish;
      gate.pending.add(finish);
      held.resolve(data);
    });
  }

  function close() {
    closed = true;
    for (const { gate, held } of gates.values()) {
      gate.release();
      held.resolve(null);
    }
  }

  return { arm, enroll, cancel, admit, close };
}

// Runs as a Playwright init script. No product state writes, request headers,
// extra GETs, captures or renderer invalidations. Keep the actual fetch/json
// promises; observe the body the app read, not Playwright route completion.
export function installAfterSettlement(discovery) {
  const nativeFetch = window.fetch;
  const nativeJson = Response.prototype.json;
  const generations = new WeakMap();
  const responses = new WeakMap();
  const attempts = [];
  let generation = 0;
  let currentProducer;
  let confirmedBody;
  let contentEpoch = 0;
  window.fetch = function (url, options) {
    const result = nativeFetch.apply(this, arguments);
    const signal = options?.signal;
    if (
      !signal ||
      signal.aborted ||
      (options.method ?? "GET") !== "GET" ||
      typeof url !== "string" ||
      !URL.canParse(url, location.href)
    )
      return result;
    const target = new URL(url, location.href);
    if (target.origin !== location.origin) return result;
    let producer = generations.get(signal);
    let attempt;
    if (target.pathname === discovery) {
      if (!producer) {
        producer = { generation: ++generation, signal, attempts: [] };
        generations.set(signal, producer);
        currentProducer = producer;
      }
      attempt = {
        id: attempts.length + 1,
        generation: producer.generation,
        signal,
      };
      attempts.push(attempt);
      producer.attempts.push(attempt);
    } else if (
      producer !== currentProducer ||
      !producer?.asset ||
      producer.attempts.length !== 1 ||
      target.pathname !== `/api/v1/library/${producer.asset.asset_id}`
    ) {
      return result;
    }
    void result.then(
      (response) => {
        if (attempt) attempt.status = response.status;
        if (response.status === 200)
          responses.set(response, { producer, attempt });
      },
      () => {},
    );
    return result;
  };
  Response.prototype.json = function () {
    const result = nativeJson.apply(this, arguments);
    const observed = responses.get(this);
    if (observed) {
      responses.delete(this);
      void result
        .then((data) => {
          const { producer, attempt } = observed;
          const current =
            producer === currentProducer && !producer.signal.aborted;
          if (!attempt) {
            if (!current || producer.attempts.length !== 1) return;
            const { asset_id, file_id } = producer.asset;
            if (data?.id !== asset_id || !Array.isArray(data.files)) return;
            // This fixture has one ready GLB. Match its stable Library file,
            // format and availability, not the renewable download URL.
            const file = data.files.find(({ id }) => id === file_id);
            producer.hasFile = !!(
              data.status === "ready" &&
              file?.format === "glb" &&
              file.download_url
            );
            // Incompatible scoped metadata has already invalidated the file
            // lifetime, even if a newer request aborts this one before confirm.
            if (!producer.hasFile) confirmedBody = undefined;
            return;
          }
          attempt.revision = data?.scene_revision;
          attempt.at = performance.now();
          if (!current || !Number.isSafeInteger(attempt.revision)) return;
          attempt.identity = JSON.stringify(data);
          const [first, second] = producer.attempts;
          // The natural producer reuses one signal for discover -> assets ->
          // confirm. A second generation's initial read is not confirmation.
          if (attempt === first) {
            const op = data.proposals?.[0]?.operations?.[0];
            if (op?.op === "create_model") producer.asset = op.data?.asset;
            // Incompatible discovery/lease breaks the acknowledged content
            // lifetime; a later return to equal bytes cannot resurrect it.
            if (confirmedBody !== first.identity) confirmedBody = undefined;
          } else if (attempt === second) {
            if (first.identity !== second.identity || !producer.hasFile) {
              confirmedBody = undefined;
              return;
            }
            if (confirmedBody !== first.identity) {
              confirmedBody = first.identity;
              contentEpoch++;
            }
            producer.confirmation = {
              generation: second.generation,
              first: first.id,
              second: second.id,
              at: second.at,
              revision: second.revision,
              contentEpoch,
            };
          }
        })
        .catch(() => {});
    }
    return result;
  };

  const ids = new WeakMap();
  const renderers = new WeakMap();
  const acknowledgements = new WeakMap();
  let presentationId = 0;
  let rendererId = 0;
  // The DOM exposes the selected side, but not its ETag or acknowledged
  // presentation. Read the mounted providers via this canvas' React ancestry
  // (shape, not minified names); fail closed if the owners are absent. Do not
  // publish handles or touch store mutators, renderer callbacks or guards.
  function read(canvas, live = false) {
    const key = Object.keys(canvas).find((key) =>
      key.startsWith("__reactFiber$"),
    );
    let state, viewport;
    for (
      let fiber = canvas[key];
      fiber && !(state && viewport);
      fiber = fiber.return
    ) {
      const value = fiber.memoizedProps?.value;
      if (!state && value?.getState && value.getInitialState) {
        const candidate = value.getState();
        if (candidate && "heldCommentAfter" in candidate) state = candidate;
      }
      if (!viewport && value?.frameCapture?.readFrame && value.orbitCamera)
        viewport = value;
    }
    if (!state || !viewport) return null;
    const capture = viewport.frameCapture;
    const { connection, rendererGeneration } = capture;
    // Read the same renderer lifetime and error source as the editor, without
    // calling checkRenderer/getCamera (which can retire product state).
    if (
      !connection ||
      capture.error ||
      !Number.isSafeInteger(rendererGeneration) ||
      (live && connection.readError?.())
    )
      return null;
    if (renderers.get(capture)?.generation !== rendererGeneration)
      renderers.set(capture, {
        generation: rendererGeneration,
        id: ++rendererId,
      });
    const preview = state.pendingScenePreview;
    const stamp = preview?.presentation;
    if (stamp && !ids.has(stamp)) ids.set(stamp, ++presentationId);
    const revision = Number(/^"(\d+)"$/.exec(preview?.etag)?.[1]);
    const pair = currentProducer?.confirmation;
    const confirmation =
      pair && pair.revision === revision && !currentProducer.signal.aborted
        ? pair
        : null;
    const comparison = canvas
      .closest("[data-project-scene]")
      ?.querySelector('[aria-label="Scene comparison"]');
    const ordinaryAfter = [
      ...(comparison?.querySelectorAll('button[aria-pressed="true"]:enabled') ??
        []),
    ].some(
      (button) =>
        button.textContent.trim() === "After" &&
        button.checkVisibility({ visibilityProperty: true }),
    );
    return {
      sequence: capture.readFrame()?.sequence ?? null,
      renderer: renderers.get(capture).id,
      presentation: stamp ? ids.get(stamp) : null,
      revision,
      cameraRevision: preview?.pairedCommentCamera?.revision,
      ordinaryAfter:
        ordinaryAfter &&
        !preview?.before &&
        !state.sceneReview &&
        !state.sceneApplyHandoff,
      held: !!state.heldCommentAfter,
      rendered: preview?.rendered === true,
      included: [...(preview?.status ?? [])]
        .filter(([, status]) => status.state === "included")
        .map(([pin, status]) => [pin, status.revision]),
      surfaces: [...(stamp?.commentSurfaces ?? [])],
      confirmation,
      pose: live ? viewport.orbitCamera.current?.get() : undefined,
    };
  }

  function completed(canvas, before, started) {
    const seen = read(canvas);
    if (!seen) return null;
    // rendered is the product's exact-presentation ack from the native
    // completion callback, not video continuity or a React commit by itself.
    if (
      before?.presentation &&
      before.presentation === seen.presentation &&
      before.renderer === seen.renderer &&
      !before.rendered &&
      seen.rendered &&
      !seen.held &&
      Number.isSafeInteger(before.sequence) &&
      seen.sequence > before.sequence &&
      seen.confirmation &&
      seen.confirmation.at < started
    ) {
      acknowledgements.set(canvas, {
        presentation: seen.presentation,
        renderer: seen.renderer,
        sequence: seen.sequence,
        confirmation: seen.confirmation,
      });
    }
    return { ...seen, acknowledgement: acknowledgements.get(canvas) };
  }

  function qualifies(frame, expected) {
    const seen = frame?.observation;
    const ack = seen?.acknowledgement;
    return !!(
      seen?.confirmation &&
      seen.confirmation.at < frame.started &&
      ack?.presentation === seen.presentation &&
      ack.renderer === seen.renderer &&
      // The exact stamp's original native ack is not a request lease. An
      // unchanged producer refresh still needs its own post-confirmation
      // native repaint (below), but not a second rendered false→true edge.
      ack.confirmation.contentEpoch === seen.confirmation.contentEpoch &&
      ack.sequence > expected.afterNative &&
      ack.sequence <= seen.sequence &&
      frame.number > expected.afterSample &&
      frame.owner === expected.owner &&
      frame.exposedGreen >= 18 &&
      frame.exposedBlue >= 18 &&
      Number.isSafeInteger(frame.nativeBefore) &&
      Number.isSafeInteger(expected.afterNative) &&
      seen.sequence > frame.nativeBefore &&
      seen.sequence > expected.afterNative &&
      ordinary(seen, expected)
    );
  }

  function ordinary(seen, expected) {
    return (
      seen.ordinaryAfter &&
      !seen.held &&
      seen.rendered &&
      seen.revision === expected.revision &&
      seen.cameraRevision === expected.revision &&
      seen.presentation &&
      seen.presentation !== expected.previousPresentation &&
      expected.peers.every((pin) =>
        seen.included.some(
          ([id, revision]) =>
            id === pin && revision === expected.proposalRevision,
        ),
      ) &&
      seen.surfaces.some(
        ([id, owner]) =>
          id === expected.object &&
          owner.proposalId === expected.proposal &&
          owner.revision === expected.proposalRevision,
      )
    );
  }

  function current(selector, expected) {
    const canvas = document.querySelector(selector);
    if (!canvas?.checkVisibility({ visibilityProperty: true })) return false;
    const frame = window.afterSendWitness.latest.get(canvas);
    if (!qualifies(frame, expected)) return false;
    const live = read(canvas, true);
    const seen = frame.observation;
    // The sample proves paint and ack at draw time only. In this same turn,
    // require the exact live frame, renderer, presentation and confirming
    // request (globally unique second id), even if nothing has redrawn.
    if (
      !live?.pose ||
      live.sequence !== seen.sequence ||
      live.renderer !== seen.renderer ||
      live.presentation !== seen.presentation ||
      live.confirmation?.second !== seen.confirmation.second ||
      !ordinary(live, expected)
    )
      return false;
    return { frame: { ...frame, points: undefined }, pose: live.pose };
  }

  window.afterSettlement = {
    read,
    completed,
    qualifies,
    current,
    discoveryLog: () =>
      attempts.map(({ signal, id, generation, status, revision, at }) => ({
        id,
        generation,
        status,
        revision,
        at,
        aborted: signal.aborted,
      })),
  };
}
