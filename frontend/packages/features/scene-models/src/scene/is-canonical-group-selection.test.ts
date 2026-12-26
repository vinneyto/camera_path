import { expect, it } from "vitest";
import type { SceneObject } from "@camera-path/types/api";
import { isCanonicalGroupSelection } from "./is-canonical-group-selection";

it("does not write a group through a proposed member, deletion, or change of ancestry", () => {
  const saved = [
    { id: "parent", group: true, parent_id: null },
    { id: "group", group: true, parent_id: "parent" },
    { id: "part", parent_id: "group" },
    { id: "light", parent_id: "group" },
    { id: "neighbor", parent_id: null },
  ] as SceneObject[];
  const run = (shown: SceneObject[], canEdit = (_id: string) => true) =>
    isCanonicalGroupSelection(["parent"], "group", saved, shown, canEdit);
  expect(run([...saved])).toBe(true);
  expect(run(saved.filter(({ id }) => id !== "part"))).toBe(false);
  expect(
    run([...saved, { id: "proposed", parent_id: "group" } as SceneObject]),
  ).toBe(false);
  expect(run([...saved], (id) => id !== "light")).toBe(false);
  expect(run([...saved], (id) => id !== "neighbor")).toBe(true);
});
