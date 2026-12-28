import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function verifyComparison({
  page,
  browser,
  layout,
  mobile,
  side,
  renderer,
  captureDir,
  capturePending,
  captureTheme,
  primary,
  primaryDot,
  other,
  before,
  after,
  apply,
  assertNoModal,
  canvas,
  interact,
  ready,
  save,
  frame,
  expectFrame,
  read,
  scenePath,
  diffPath,
  pin,
  model,
  etag,
  revision,
  proposalReads,
  attempts,
  deletes,
  unexpectedWrites,
  errors,
  holdMesh,
  heldApply,
  releaseApply,
  holdStaleRefresh,
  readInterveningEtag,
  holdPreflight,
  holdApplyResponse,
}) {
  assert.equal(
    (await frame()).meshReady,
    false,
    "After's replacement GLB is still held",
  );
  await interact(primary);
  await before.waitFor();
  const comparison = page.getByRole("group", { name: "Scene comparison" });
  assert.equal(await comparison.count(), 1);
  const choose = async (choice) => {
    const control = choice === "before" ? before : after;
    if ((await control.getAttribute("aria-pressed")) !== "true")
      await interact(control);
    await expectFrame(choice === "before" ? 0 : 1.4, true, false);
  };
  const style = (control) =>
    control.evaluate(async (el) => {
      await Promise.all(
        el.getAnimations().map((animation) => animation.finished),
      );
      const { backgroundColor, color } = getComputedStyle(el);
      return { backgroundColor, color };
    });
  const styleTheme = (theme) =>
    page.evaluate((theme) => {
      // Test the app theme class independently of the browser color scheme.
      document.documentElement.classList.toggle("dark", theme === "dark");
    }, theme);
  const colors = [];
  const expected = [];
  for (const pressed of ["after", "before"]) {
    await choose(pressed);
    if (!mobile) await page.mouse.move(1, 1);
    for (const theme of ["light", "dark"]) {
      await styleTheme(theme);
      const active = pressed === "before" ? before : after;
      const inactive = pressed === "before" ? after : before;
      assert.equal(await active.getAttribute("aria-pressed"), "true");
      assert.equal(await inactive.getAttribute("aria-pressed"), "false");
      colors.push({
        theme,
        pressed,
        selected: await style(active),
        inactive: await style(inactive),
      });
      expected.push({
        theme,
        pressed,
        selected:
          theme === "dark"
            ? { backgroundColor: "rgb(255, 255, 255)", color: "rgb(0, 0, 0)" }
            : { backgroundColor: "rgb(0, 0, 0)", color: "rgb(255, 255, 255)" },
      });
    }
  }
  assert.deepEqual(
    colors.map(({ theme, pressed, selected }) => ({
      theme,
      pressed,
      selected,
    })),
    expected,
    "both positions use the app theme's solid pressed colors",
  );
  for (const { inactive, selected } of colors) {
    assert.equal(inactive.backgroundColor, "rgba(0, 0, 0, 0)");
    assert.notEqual(inactive.color, selected.color);
  }
  assert.notEqual(
    await comparison.evaluate((el) => getComputedStyle(el).backdropFilter),
    "none",
  );
  if (!mobile) {
    await page.keyboard.press("Tab");
    await before.focus();
    assert.equal(
      await before.evaluate((el) => el.matches(":focus-visible")),
      true,
    );
    assert.notEqual(
      await before.evaluate((el) => getComputedStyle(el).boxShadow),
      "none",
    );
  }
  await styleTheme(captureTheme);
  await choose(side);
  await ready();

  const assertPinned = async () => {
    for (const candidate of ["before", "after"]) {
      const button = page.getByRole("button", {
        name: candidate === "before" ? "Before" : "After",
        exact: true,
        includeHidden: true,
      });
      assert.equal(
        await button.getAttribute("aria-pressed"),
        String(side === candidate),
      );
    }
    assert.equal((await frame()).x, side === "before" ? 0 : 1.4);
    assert.equal(
      await canvas.evaluate((el) => el === document.querySelector("canvas")),
      true,
    );
  };
  const camera = (await frame()).camera;
  await assertPinned();
  await assertNoModal();
  assert.deepEqual(attempts, []);
  assert.deepEqual(proposalReads, []);
  assert.deepEqual(unexpectedWrites, []);
  assert.equal((await read(scenePath)).headers.get("etag"), etag);
  const exactReads = () =>
    proposalReads.filter((path) => path === diffPath(pin)).length;
  const draft = await (await read(diffPath(pin))).json();
  const reviewedPayload = { proposal_id: draft.proposal_id, revision };
  const key = !mobile && side === "after" ? "Enter" : undefined;
  const repeatWhileHeld = async () => {
    assert.equal(await apply.isDisabled(), true);
    await apply.evaluate((button) => {
      button.click();
      button.click();
    });
    await assertNoModal();
  };
  const capture = async (pending) => {
    if (!mobile) await page.mouse.move(1, 1);
    const path = join(
      captureDir,
      `${layout}-${captureTheme}-${side}${pending ? "-pending-write" : ""}.png`,
    );
    const state = {
      layout,
      theme: captureTheme,
      side,
      renderer,
      browser: browser.version(),
      viewport: page.viewportSize(),
      dpr: await page.evaluate(() => devicePixelRatio),
      applyEnabled: await apply.isEnabled(),
      modal: false,
      browserApplyRequests: attempts.length,
      committedWrites: attempts.filter(({ status }) => status === 200).length,
      colors: colors.find(
        (row) => row.theme === captureTheme && row.pressed === side,
      ).selected,
    };
    await page.screenshot({ path, fullPage: true, animations: "disabled" });
    await writeFile(path + ".json", JSON.stringify(state, null, 2));
  };
  if (captureDir) {
    holdMesh.resolve();
    await page.waitForFunction(() => window.readReviewFrame().meshReady);
    if (!capturePending) {
      await capture(false);
      assert.deepEqual(attempts, []);
      assert.deepEqual(unexpectedWrites, []);
      assert.deepEqual(errors, []);
      return;
    }
  }

  const commit = async (expectedEtag) => {
    const success = page.getByText("Scene proposal applied.", { exact: true });
    const pending = page.getByText("Applying scene proposal…", { exact: true });
    const previousAttempts = attempts.length;
    const previousReads = exactReads();
    const preflight = holdPreflight();
    const response = holdApplyResponse();
    try {
      await save({ key, rapid: true });
      await preflight.arrived.promise;
      await assertPinned();
      await repeatWhileHeld();
      assert.equal(exactReads(), previousReads + 1);
      assert.equal(attempts.length, previousAttempts);
      preflight.release.resolve();
      await response.arrived.promise;
      await pending.waitFor();
      await assertPinned();
      await repeatWhileHeld();
      assert.equal(exactReads(), previousReads + 1);
      assert.equal(attempts.length, previousAttempts + 1);
      assert.deepEqual(attempts.at(-1), {
        etag: expectedEtag,
        body: reviewedPayload,
        status: 200,
      });
      assert.equal((await (await read(diffPath(pin))).json()).state, "applied");
      if (capturePending) {
        await capture(true);
        // Keep the real acknowledgment held past the success banner's window.
        await new Promise((resolve) => setTimeout(resolve, 5100));
        assert.equal(await pending.isVisible(), true);
        assert.equal(await success.count(), 0);
      }
    } finally {
      preflight.release.resolve();
      holdMesh.resolve();
      response.release.resolve();
    }
    await success.waitFor();
    const successBanner = success.locator("..");
    assert.equal(
      await successBanner.getByRole("button", { name: "Dismiss" }).isVisible(),
      true,
    );
    const captureSuccess = (suffix) =>
      page.screenshot({
        path: join(
          captureDir,
          `${layout}-${captureTheme}-${side}-${suffix}.png`,
        ),
        animations: "disabled",
      });
    if (capturePending) await captureSuccess("success-visible");
    await success.waitFor({ state: "detached", timeout: 10000 });
    if (capturePending) await captureSuccess("success-expired");
    assert.equal(attempts.length, previousAttempts + 1);
    await assertNoModal();
    await page.reload({ waitUntil: "commit" });
    await expectFrame(1.4, true, false);
    assert.equal(await primary.count(), 0);
    await other.waitFor();
    assert.deepEqual(deletes, []);
    assert.deepEqual(unexpectedWrites, []);
    assert.deepEqual(errors, []);
  };
  if (capturePending) {
    await commit(etag);
    return;
  }

  // Change presentations while the real exact-proposal preflight is held.
  // Even switching back does not revive the initial Apply intent.
  const preflight = holdPreflight();
  try {
    await save({
      key: !mobile && side === "before" ? "Space" : undefined,
      rapid: true,
    });
    await preflight.arrived.promise;
    await assertPinned();
    assert.deepEqual((await frame()).camera, camera);
    await repeatWhileHeld();
    await choose(side === "before" ? "after" : "before");
    await choose(side);
  } finally {
    preflight.release.resolve();
  }
  await ready();
  assert.equal(exactReads(), 1);
  assert.deepEqual(attempts, []);
  assert.equal((await read(scenePath)).headers.get("etag"), etag);

  // Reject the exact selected pair with a real independent revision advance.
  await save({ key, rapid: true });
  await heldApply.promise;
  await assertPinned();
  assert.equal((await frame()).acknowledgedAfter, false);
  await repeatWhileHeld();
  assert.equal(exactReads(), 2);
  assert.deepEqual(attempts, [{ etag, body: reviewedPayload }]);
  releaseApply.resolve();
  const rejected = page
    .getByRole("alert")
    .filter({ hasText: /Conflict:.*not applied/i });
  await rejected.waitFor();
  await primaryDot.waitFor({ state: "attached" });
  assert.equal(await apply.isDisabled(), true);
  assert.deepEqual(attempts, [{ etag, body: reviewedPayload, status: 409 }]);
  assert.deepEqual(await (await read(diffPath(pin))).json(), draft);
  const staleScene = await read(scenePath);
  assert.equal(staleScene.headers.get("etag"), readInterveningEtag());
  assert.equal(
    (await staleScene.json()).find(({ id }) => id === model).position[0],
    0,
  );
  holdStaleRefresh.resolve();
  const freshEtag = readInterveningEtag();
  await page.waitForFunction(
    (tag) => window.readReviewFrame().revision === Number(tag.slice(1, -1)),
    freshEtag,
  );
  await ready();
  await primaryDot.waitFor({ state: "detached" });
  assert.equal(await rejected.count(), 0);
  assert.equal(attempts.length, 1);

  await choose(side);
  await commit(freshEtag);
  assert.deepEqual(attempts, [
    { etag, body: reviewedPayload, status: 409 },
    { etag: freshEtag, body: reviewedPayload, status: 200 },
  ]);
  console.log(
    `${layout}/${side}: direct ${key ?? (mobile ? "tap" : "click")}, stale 409, duplicate activation blocked through held preflight and response; one selected commit, other draft survives reload`,
  );
}
