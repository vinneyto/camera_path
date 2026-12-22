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
  captureTheme,
  primary,
  primaryDot,
  other,
  before,
  after,
  apply,
  confirm,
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
  const openConfirmation = async () => {
    await interact(apply);
    const dialog = page.getByRole("alertdialog", {
      name: "Apply reviewed scene proposal?",
      exact: true,
    });
    await dialog
      .getByText(
        "This saves only the change from this thread. The pin leaves the scene; its thread and files are kept.",
        { exact: true },
      )
      .waitFor();
    await confirm.waitFor();
    await assertPinned();
  };
  const cancel = async () => {
    await interact(page.getByRole("button", { name: "Cancel", exact: true }));
    await confirm.waitFor({ state: "hidden" });
  };
  if (captureDir) {
    holdMesh.resolve();
    await page.waitForFunction(() => window.readReviewFrame().meshReady);
    if (!mobile) await page.mouse.move(1, 1);
    const path = join(captureDir, `${layout}-${captureTheme}-${side}.png`);
    const state = {
      layout,
      theme: captureTheme,
      side,
      renderer,
      browser: browser.version(),
      viewport: page.viewportSize(),
      dpr: await page.evaluate(() => devicePixelRatio),
      applyEnabled: await apply.isEnabled(),
      colors: colors.find(
        (row) => row.theme === captureTheme && row.pressed === side,
      ).selected,
    };
    await page.screenshot({ path, fullPage: true, animations: "disabled" });
    await openConfirmation();
    await cancel();
    assert.deepEqual(attempts, []);
    assert.deepEqual(unexpectedWrites, []);
    assert.deepEqual(errors, []);
    await writeFile(
      path + ".json",
      JSON.stringify({ ...state, writes: 0 }, null, 2),
    );
    return;
  }
  await openConfirmation();
  assert.deepEqual((await frame()).camera, camera);
  await cancel();
  assert.deepEqual(attempts, []);
  assert.equal((await read(scenePath)).headers.get("etag"), etag);

  // Change presentations while the real exact-proposal preflight is held.
  // Even switching back does not revive its confirmation handle.
  const preflight = holdPreflight();
  try {
    await save();
    await preflight.arrived.promise;
    await choose(side === "before" ? "after" : "before");
    await choose(side);
  } finally {
    preflight.release.resolve();
  }
  await ready();
  assert.deepEqual(attempts, []);
  assert.equal((await read(scenePath)).headers.get("etag"), etag);

  // Reject the exact selected pair with a real independent revision advance.
  await save();
  await heldApply.promise;
  await assertPinned();
  assert.equal((await frame()).acknowledgedAfter, false);
  assert.equal(await apply.isDisabled(), true);
  assert.deepEqual(attempts, [{ etag, body: { revision } }]);
  releaseApply.resolve();
  const rejected = page
    .getByRole("alert")
    .filter({ hasText: /Conflict:.*not applied/i });
  await rejected.waitFor();
  await primaryDot.waitFor({ state: "attached" });
  assert.equal(await apply.isDisabled(), true);
  assert.deepEqual(attempts, [{ etag, body: { revision }, status: 409 }]);
  assert.equal((await (await read(diffPath(pin))).json()).state, "draft");
  assert.equal(
    (await (await read(scenePath)).json()).find(({ id }) => id === model)
      .position[0],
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
  await save();
  holdMesh.resolve();
  await page.getByText("Scene proposal applied.", { exact: true }).waitFor();
  assert.deepEqual(attempts, [
    { etag, body: { revision }, status: 409 },
    { etag: freshEtag, body: { revision }, status: 200 },
  ]);
  await page.reload({ waitUntil: "commit" });
  await expectFrame(1.4, true, false);
  assert.equal(await primary.count(), 0);
  await other.waitFor();
  assert.deepEqual(deletes, []);
  assert.deepEqual(unexpectedWrites, []);
  assert.deepEqual(errors, []);
  console.log(
    `${layout}/${side}: 409 then new explicit review, one committed Apply, other draft survives reload`,
  );
}
