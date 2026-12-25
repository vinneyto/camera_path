import type { CommentProposalVersion } from "@camera-path/types/api";
import { expect, it } from "vitest";
import { verifyCommentProposalReceipt } from "./verify-comment-proposal-receipt";

const receipt = { version_id: "old", applied_scene_revision: 8 };
const version: CommentProposalVersion = {
  version_id: "old",
  message_id: "activity-old",
  number: 1,
  base_scene_revision: 5,
  state: "applied",
  operations: [{ op: "delete_model", object_id: "placement" }],
  summary: "Remove placement",
  asset_files: [],
  review_token: null,
  receipt,
};

it("requires the exact receipt and a canonical read that has caught up", () => {
  const exact = { scene_revision: 8, version };
  expect(verifyCommentProposalReceipt("old", exact, 8, undefined)).toBe(true);
  expect(verifyCommentProposalReceipt("old", exact, 11, receipt)).toBe(true);
  expect(verifyCommentProposalReceipt("old", exact, 7, receipt)).toBe(false);
  expect(verifyCommentProposalReceipt("new", exact, 9, undefined)).toBe(false);
  expect(
    verifyCommentProposalReceipt("old", exact, 9, {
      ...receipt,
      applied_scene_revision: 9,
    }),
  ).toBe(false);
  expect(
    verifyCommentProposalReceipt(
      "old",
      { ...exact, version: { ...version, receipt: null, state: "conflict" } },
      9,
      undefined,
    ),
  ).toBe(false);
});
