import { expect, it } from "vitest";
import {
  indexCommentSceneProposals,
  type DiscoveredSceneProposal,
} from "./index-comment-scene-proposals";

const legacy = {
  pin_id: "old",
  state: "draft",
  revision: 1,
  receipt: null,
  operations: [],
} satisfies DiscoveredSceneProposal;

it("keeps old wire-shaped singletons but never substitutes for a present empty peer list", () => {
  const current = {
    ...legacy,
    pin_id: "current",
    proposal_id: "shared",
    pin_ids: [],
  };
  const index = indexCommentSceneProposals("project", [legacy, current]);
  expect([...index.byPin.keys()]).toEqual(["old"]);
  expect(index.byPin.get("old")?.proposal.proposal_id).toBeUndefined();
});

it("does not switch owner/order when the compatibility pin changes or reuse it across projects", () => {
  const initial = {
    ...legacy,
    pin_id: "a",
    proposal_id: "shared",
    pin_ids: ["a", "z"],
  };
  const active = { ...initial, pin_id: "z", pin_ids: ["z"] };
  const disjoint = { ...legacy, pin_id: "m", proposal_id: "m", pin_ids: ["m"] };
  const one = indexCommentSceneProposals("one", [initial, initial, disjoint]);
  const survivor = indexCommentSceneProposals("one", [active, disjoint]);
  const two = indexCommentSceneProposals("two", [active, disjoint]);
  expect(one.byPin.get("a")).toBe(one.byPin.get("z"));
  expect(survivor.byPin.has("a")).toBe(false);
  expect(survivor.entries.map(({ key }) => key)).toEqual(
    one.entries.map(({ key }) => key),
  );
  expect(two.byPin.get("z")?.key).not.toBe(survivor.byPin.get("z")?.key);
});
