import { ApiError } from "@camera-path/api/client/orval-fetch";
import type { SceneReviewNotice } from "@camera-path/store/editor-store";
import type {
  CommentSceneDiffReceipt,
  SceneObject,
} from "@camera-path/types/api";

export type ReviewedScenePair = Readonly<{
  projectId: string;
  pinId: string;
  etag: string;
  revision: number;
  objects: readonly SceneObject[];
}>;

type Refresh = (
  pair: ReviewedScenePair,
  acknowledged?: CommentSceneDiffReceipt,
) => Promise<"applied" | "not-applied" | "uncertain">;

export function createCommentSceneApply(
  publish: (notice: SceneReviewNotice) => void,
) {
  let attempt: (() => ReturnType<Refresh>) | undefined;
  let pending = false;

  async function reconcile() {
    try {
      const outcome = await attempt?.();
      if (outcome === "applied") {
        attempt = undefined;
        publish({ kind: "applied", text: "Scene proposal applied." });
        return;
      }
      if (outcome === "not-applied") {
        attempt = undefined;
        publish({
          kind: "rejected",
          text: "The proposal was not applied. Start a fresh review.",
        });
        return;
      }
    } catch {
      // A stale or unavailable GET is not evidence that the Apply failed.
    }
    publish({
      kind: "uncertain",
      text: "Apply could not be verified. Refresh its status without applying again.",
    });
  }

  return {
    isBlocked: () => pending || !!attempt,
    async dispatch(
      pair: ReviewedScenePair,
      send: (pair: ReviewedScenePair) => Promise<CommentSceneDiffReceipt>,
      refresh: Refresh,
    ) {
      if (pending || attempt) return;
      pending = true;
      publish({ kind: "pending", text: "Applying scene proposal…" });
      try {
        let acknowledged: CommentSceneDiffReceipt | undefined;
        try {
          acknowledged = await send(pair);
        } catch (error) {
          if (
            error instanceof ApiError &&
            [401, 403, 404, 409, 413, 422, 428, 503].includes(error.status)
          ) {
            publish({
              kind: "rejected",
              text: `${error.message} The proposal was not applied. Start a fresh review.`,
            });
            return;
          }
        }
        attempt = () => refresh(pair, acknowledged);
        await reconcile();
      } finally {
        pending = false;
      }
    },
    async retryRefresh() {
      if (pending || !attempt) return;
      pending = true;
      publish({ kind: "pending", text: "Refreshing Apply status…" });
      try {
        await reconcile();
      } finally {
        pending = false;
      }
    },
  };
}
