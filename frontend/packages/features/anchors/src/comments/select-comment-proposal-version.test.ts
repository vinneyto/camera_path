import type { CommentProposalVersion } from "@camera-path/types/api";
import { expect, it } from "vitest";
import { selectCommentProposalVersion } from "./select-comment-proposal-version";

function proposal(id: string, number: number): CommentProposalVersion {
  return {
    version_id: id,
    message_id: `msg-${id}`,
    number,
    summary: id,
    base_scene_revision: 2,
    state: "pending",
    review_token: id,
    receipt: null,
    operations: [{ op: "delete_model", object_id: "target" }],
    asset_files: [],
  };
}

it("follows latest by default, but preserves an exact explicit choice through a publication and reread", () => {
  const one = proposal("one", 1);
  const two = proposal("two", 2);
  const three = proposal("three", 3);
  expect(selectCommentProposalVersion([one, two], undefined)).toBe(two);
  expect(selectCommentProposalVersion([one, two], one.version_id)).toBe(one);
  expect(selectCommentProposalVersion([one, two, three], one.version_id)).toBe(
    one,
  );
  const reread = structuredClone([one, two, three]);
  expect(selectCommentProposalVersion(reread, one.version_id)).toBe(reread[0]);
  expect(selectCommentProposalVersion(reread, undefined)).toBe(reread[2]);
});

it("does not fall back to another version if the selected identity is unavailable or conflicts", () => {
  const one = {
    ...proposal("one", 1),
    state: "conflict" as const,
    review_token: null,
  };
  const two = proposal("two", 2);
  expect(selectCommentProposalVersion([two], "one")).toBeUndefined();
  expect(selectCommentProposalVersion([one, two], "one")).toBe(one);
});
