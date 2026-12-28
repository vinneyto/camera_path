import { describe, expect, it } from "vitest";
import type { CommentSceneProposal } from "@camera-path/types/api";
import { composeCommentSceneDiffs } from "./compose-comment-scene-diffs";

function proposal(
  pin_id: string,
  ...operations: CommentSceneProposal["operations"]
): CommentSceneProposal {
  return {
    pin_id,
    pin_ids: [pin_id],
    proposal_id: pin_id,
    operations,
    receipt: null,
    revision: 1,
    state: "draft",
  };
}

describe("project viewport appearance previews", () => {
  const sceneEtag = '"4"';
  const appearance = {
    background: { light: "#d8c8b7", dark: "#39302b" },
    vignette: {
      enabled: false,
      size: 0.38,
      intensity: 0.22,
      softness: 1,
      tint: "#3b2e25",
    },
  };
  const background = proposal("a", {
    op: "set_viewport_background",
    changes: { light: null },
  });
  const vignette = proposal("b", {
    op: "set_viewport_vignette",
    changes: { enabled: true, size: 0.6 },
  });

  it("folds both independently and omits only the focused pin on Before", () => {
    const compose = (beforePinId: string) =>
      composeCommentSceneDiffs(
        "project",
        [],
        [background, vignette],
        new Map(),
        {
          sceneEtag,
          beforePinId,
          appearance,
        },
      );
    const after = {
      background: { ...appearance.background, light: null },
      vignette: { ...appearance.vignette, enabled: true, size: 0.6 },
    };
    expect(compose("a").afterAppearance).toEqual(after);
    expect(compose("a").beforeAppearance).toEqual({
      ...after,
      background: appearance.background,
    });
    expect(compose("b").beforeAppearance).toEqual({
      ...after,
      vignette: appearance.vignette,
    });
    expect(appearance.background.light).toBe("#d8c8b7");
    expect(appearance.vignette.enabled).toBe(false);
  });

  it("does not leak a valid appearance prefix from a failed draft", () => {
    const rejected = proposal("c", ...vignette.operations, {
      op: "delete_model",
      object_id: "missing",
    });
    const result = composeCommentSceneDiffs(
      "project",
      [],
      [background, rejected],
      new Map(),
      {
        sceneEtag,
        appearance,
      },
    );
    expect(result.status.get("c")?.state).toBe("canonical-conflict");
    expect(result.afterAppearance).toEqual({
      ...appearance,
      background: { light: null, dark: "#39302b" },
    });
  });

  it("applies a reset only to vignette and keeps same-draft writes ordered", () => {
    const combined = proposal(
      "c",
      ...vignette.operations,
      ...background.operations,
      {
        op: "set_viewport_vignette",
        changes: null,
      },
    );
    const result = composeCommentSceneDiffs(
      "project",
      [],
      [combined],
      new Map(),
      {
        sceneEtag,
        appearance,
        beforePinId: "c",
      },
    );
    expect(result.beforeAppearance).toEqual(appearance);
    expect(result.afterAppearance).toEqual({
      ...appearance,
      background: { light: null, dark: "#39302b" },
    });
  });

  it("owns explicitly cleared Light but not omitted Dark even in a mixed structural proposal", () => {
    const clear = {
      ...background,
      projection: {
        scene_revision: 4,
        required_files: [],
        removed_object_ids: [],
        upserts: [],
      },
    };
    const mixed = proposal(
      "b",
      {
        op: "set_viewport_background",
        changes: { light: "#ff0000", dark: "#0000ff" },
      },
      ...vignette.operations,
    );
    const dark = proposal("c", {
      op: "set_viewport_background",
      changes: { dark: "#114477" },
    });
    const pair = composeCommentSceneDiffs(
      "project",
      [],
      [dark, mixed, clear],
      new Map(),
      {
        sceneEtag,
        appearance,
        beforePinId: "a",
      },
    );
    expect(pair.status.get("a")?.state).toBe("included");
    expect(pair.status.get("b")?.state).toBe("preview-conflict");
    expect(pair.status.get("c")?.state).toBe("included");
    expect(pair.beforeAppearance).toEqual({
      ...appearance,
      background: { ...appearance.background, dark: "#114477" },
    });
    expect(pair.afterAppearance).toEqual({
      ...appearance,
      background: { light: null, dark: "#114477" },
    });
  });

  it.each([null, { enabled: false }] as const)(
    "keeps vignette together when the first proposal patches %j",
    (changes) => {
      const saved = {
        ...appearance,
        vignette: { ...appearance.vignette, enabled: true, size: 0.8 },
      };
      const first = proposal("a", { op: "set_viewport_vignette", changes });
      const next = proposal("b", {
        op: "set_viewport_vignette",
        changes: { size: 0.6 },
      });
      const pair = composeCommentSceneDiffs(
        "project",
        [],
        [next, first],
        new Map(),
        {
          sceneEtag,
          appearance: saved,
          beforePinId: "a",
        },
      );
      expect(pair.status.get("b")?.state).toBe("preview-conflict");
      expect(pair.beforeAppearance).toEqual(saved);
      expect(pair.afterAppearance).toEqual({
        ...appearance,
        vignette: {
          ...appearance.vignette,
          size: changes === null ? 0.38 : 0.8,
        },
      });
    },
  );
});
