import type { SceneObject } from "@camera-path/types/api";
import { expect, it } from "vitest";
import { readScenePanorama } from "./read-scene-panorama";

const object: SceneObject = {
  id: "skybox",
  project_id: "project",
  name: "Skybox",
  skybox: true,
  visible: true,
  parent_id: null,
  sort_order: 0,
  format: "png",
  library_asset_id: "skybox-asset",
  library_asset_file_id: "image",
  download_url: "/original.png",
  position: [0, 0, 0],
  quaternion: [0, 0, 0, 1],
  scale: [1, 1, 1],
};

it("keys the same saved file across lease renewal, not a different placement or file", () => {
  const saved = readScenePanorama([object]);
  const renewed = { ...object, download_url: "/renewed.png" };
  expect(readScenePanorama([renewed], { objects: [object] }, [object])).toEqual(
    {
      object: renewed,
      owner: saved?.owner,
      isPreview: false,
    },
  );
  for (const replacement of [
    { project_id: "new-project" },
    { id: "new-placement" },
    { library_asset_id: "new-asset" },
    { library_asset_file_id: "new-file" },
  ])
    expect(readScenePanorama([{ ...object, ...replacement }])?.owner).not.toBe(
      saved?.owner,
    );
  expect(readScenePanorama([{ ...object, visible: false }])).toBeUndefined();
});

it("separates a proposed or recreated panorama from the staged canonical owner even with the same URL", () => {
  const display = (incarnation: string) =>
    readScenePanorama(
      [object],
      {
        objects: [object],
        recreatedIds: new Set([object.id]),
        draftPlacements: new Map([[object.id, incarnation]]),
      },
      [object],
    );
  const saved = readScenePanorama([object], { objects: [object] }, [object]);
  expect(saved?.isPreview).toBe(false);
  expect(display("first")?.isPreview).toBe(true);
  expect(display("first")?.owner).not.toBe(saved?.owner);
  expect(display("first")?.owner).not.toBe(display("second")?.owner);
  const replaced = { ...object, library_asset_file_id: "old-file" };
  expect(
    readScenePanorama([object], { objects: [object] }, [replaced])?.owner,
  ).not.toBe(saved?.owner);
});
