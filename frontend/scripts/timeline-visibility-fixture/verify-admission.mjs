import assert from "node:assert/strict";
import { setTimeout as deadline } from "node:timers/promises";

export async function verifyAdmission(page, origin, mode) {
  const writes = [];
  const redAsset = Promise.withResolvers();
  const blockerAsset = Promise.withResolvers();
  const requests = {
    red: Promise.withResolvers(),
    blocker: Promise.withResolvers(),
  };
  let redReads = 0;
  let blockerReads = 0;
  let hiddenReads = 0;
  await page.route("**/timeline-test-red.ply", async (route) => {
    redReads++;
    requests.red.resolve();
    if (mode === "show" || mode === "show-successor") await redAsset.promise;
    await route.continue();
  });
  await page.route("**/timeline-test-blocker.ply", async (route) => {
    blockerReads++;
    requests.blocker.resolve();
    await blockerAsset.promise;
    await route.continue();
  });
  await page.route("**/timeline-test-hidden.ply", async (route) => {
    hiddenReads++;
    await route.continue();
  });
  await page.route("**/api/v1/**", (route) => {
    const request = route.request();
    if (request.method() !== "GET") writes.push(request.method());
    // The test supplies the discovery snapshots directly to the real action.
    if (request.url().endsWith("/comment-scene-diffs")) return;
    return route.fulfill({ status: 404, json: { detail: "Fixture only" } });
  });
  const read = () => page.evaluate(() => window.visibilityFixture.snapshot());
  const wait = (fn, arg) => page.waitForFunction(fn, arg, { timeout: 20_000 });
  const waitForRead = (name) =>
    Promise.race([
      requests[name].promise,
      deadline(10_000, undefined, { ref: false }).then(() => {
        throw new Error(`Timed out waiting for staged ${name} GET`);
      }),
    ]);
  await page.goto(
    `${origin}/scripts/timeline-visibility-fixture/?admission=${mode}`,
    { timeout: 90_000 },
  );
  try {
    await wait(() => {
      const s = window.visibilityFixture?.snapshot();
      return s?.admission.authority && s.pixels?.control[2] > 100 && !s.sorting;
    });
    if (mode !== "off") {
      const start = mode === "show-successor" ? 1.99 : 2;
      await page.evaluate(
        (elapsed) => window.visibilityFixture.seek(elapsed),
        start,
      );
      await wait(
        ({ elapsed, needRed }) => {
          const s = window.visibilityFixture.snapshot();
          return (
            s.elapsed === elapsed &&
            !s.sorting &&
            (!needRed || s.pixels.target[0] > 100)
          );
        },
        { elapsed: start, needRed: mode === "exit" },
      );
    }
    const before = await read();
    await page.evaluate(() => window.visibilityFixture.publishAdmission());
    await wait((baseline) => {
      const s = window.visibilityFixture.snapshot();
      return s.admission.shown && s.draws > baseline + 2 && !s.sorting;
    }, before.draws);
    if (mode === "show") {
      const incomplete = await read();
      assert.equal(redReads, 1);
      assert.equal(incomplete.group, true);
      assert.equal(incomplete.picks.target, null);
      assert.equal(
        incomplete.admission.rendered,
        false,
        "comparison admitted without the keyed Show's asset",
      );
      redAsset.resolve();
      await wait(() => {
        const s = window.visibilityFixture.snapshot();
        return s.pixels.target[0] > 100 && s.admission.rendered;
      });
      const resumed = await read();
      assert.equal(resumed.picks.child, null);
      assert.equal(resumed.admission.applySends, 0);
      assert.deepEqual(writes, []);
      return { mode, before, incomplete, resumed, redReads, writes };
    }
    if (mode === "exit")
      await page.evaluate(() => window.visibilityFixture.hold());
    await page.evaluate(() => window.visibilityFixture.applyAdmission());
    let pending;
    if (mode === "exit") {
      await wait(() => {
        const s = window.visibilityFixture.snapshot();
        return (
          s.entered &&
          (s.admission.showingSuccessor || s.admission.acknowledged)
        );
      });
      pending = await read();
      await page.evaluate(
        () => new Promise((resolve) => setTimeout(resolve, 4350)),
      );
      const expired = await read();
      assert.equal(
        expired.admission.acknowledged,
        undefined,
        "reduced source-exit draw acknowledged the saved successor",
      );
      assert.equal(expired.admission.held, true);
      assert.equal(expired.admission.eligiblePeer, false);
      assert.equal(
        expired.admission.native.sequence,
        pending.admission.native.sequence,
      );
      assert.equal(expired.draws, pending.draws);
      assert.deepEqual(expired.pixels, pending.pixels);
      pending = expired;
      await page.evaluate(() => window.visibilityFixture.release());
    } else if (mode === "show-successor") {
      // The independent staged blocker holds takeover at 1.99 s. Only the seek
      // to the real Show key can enroll the new red file; pending GETs stay held.
      await waitForRead("blocker");
      const preSeek = await read();
      assert.equal(preSeek.elapsed, 1.99);
      assert.equal(preSeek.admission.staged, true);
      assert.equal(preSeek.admission.held, true);
      assert.equal(preSeek.admission.acknowledged, undefined);
      assert.equal(redReads, 0);
      assert.equal(hiddenReads, 0);
      await page.evaluate(() => window.visibilityFixture.seek(2));
      await waitForRead("red");
      pending = await read();
      assert.equal(
        pending.admission.acknowledged,
        undefined,
        "saved successor acknowledged before keyed Show's staged asset",
      );
      assert.equal(pending.admission.held, true);
      assert.equal(pending.admission.staged, true);
      assert.equal(pending.admission.showingSuccessor, false);
      assert.equal(pending.admission.eligiblePeer, false);
      assert.equal(pending.picks.target, null);
      assert.deepEqual(pending.pixels.target, preSeek.pixels.target);
      assert.deepEqual(pending.pixels.control, preSeek.pixels.control);
      assert.equal(hiddenReads, 0);
      assert.equal(
        redReads,
        1,
        "saved Show must enroll the hidden staged owner",
      );
      // Let blue finish first: an exact red dependency is still withheld.
      const blockerResponse = page.waitForResponse(
        (response) =>
          response.url().endsWith("/timeline-test-blocker.ply") &&
          response.ok(),
      );
      blockerAsset.resolve();
      await (await blockerResponse).finished();
      await wait(
        (draws) => window.visibilityFixture.snapshot().draws > draws + 2,
        pending.draws,
      );
      pending = await read();
      assert.equal(pending.admission.acknowledged, undefined);
      assert.equal(pending.admission.held, true);
      assert.equal(pending.picks.target, null);
      assert.equal(redReads, 1);
      assert.equal(blockerReads, 1);
      assert.equal(hiddenReads, 0);
      redAsset.resolve();
    }
    await wait(() => {
      const { admission } = window.visibilityFixture.snapshot();
      return admission.acknowledged && admission.eligiblePeer;
    });
    const resumed = await read();
    const first = resumed.admission.acknowledged;
    assert.equal(resumed.admission.applySends, 1);
    assert.ok(first.pixels.control[2] > first.pixels.control[0] + 30);
    assert.equal(first.elapsed, mode === "show-successor" ? 2 : null);
    if (mode === "show-successor") {
      assert.ok(first.pixels.target[0] > 100);
      assert.equal(redReads, 1);
      assert.equal(blockerReads, 1);
    } else assert.ok(first.pixels.target[0] < 100);
    if (pending) assert.ok(first.sequence > pending.admission.native.sequence);
    assert.deepEqual(writes, []);
    return {
      mode,
      before,
      pending,
      resumed,
      redReads,
      blockerReads,
      hiddenReads,
      writes,
    };
  } catch (error) {
    console.error("Admission at failure:", await read().catch(() => undefined));
    throw error;
  } finally {
    redAsset.resolve();
    blockerAsset.resolve();
  }
}
