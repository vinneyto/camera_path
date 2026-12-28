import { ApiError } from "@camera-path/api/client/orval-fetch";
import type {
  SceneReviewBase,
  SceneReviewNotice,
} from "@camera-path/store/editor-store";
import type {
  CommentSceneDiffReceipt,
  CameraProposalProjection,
  SceneObject,
  ViewportAppearance,
} from "@camera-path/types/api";
import type { ScenePreviewAccess } from "./scene-preview-types";

export type ReviewedScenePair = Readonly<{
  projectId: string;
  pinId: string;
  proposalId?: string;
  pinIds?: readonly string[];
  etag: string;
  revision: number;
  structural?: true;
  camera?: CameraProposalProjection;
  createsAnchors?: true;
  objects: readonly SceneObject[];
  appearance?: ViewportAppearance;
}>;

export type SceneApplyAccess = ScenePreviewAccess &
  Readonly<{ subject: string }>;

type Refresh = (
  pair: ReviewedScenePair,
  acknowledged: CommentSceneDiffReceipt | undefined,
  access: SceneApplyAccess,
  onVerifiedApply?: (base: SceneReviewBase) => void,
) => Promise<"applied" | "not-applied" | "uncertain">;

type Attempt = {
  owner: Pick<SceneApplyAccess, "projectId" | "subject">;
  notice: SceneReviewNotice;
  running: boolean;
  read?: (access: SceneApplyAccess) => ReturnType<Refresh>;
};

export function createCommentSceneApply(
  publish: (notice: SceneReviewNotice | null) => void,
) {
  let attempt: Attempt | undefined;
  let editor: SceneApplyAccess | undefined;

  function owns(job: Attempt, access = editor) {
    return (
      access?.projectId === job.owner.projectId &&
      access.subject === job.owner.subject &&
      access.isCurrent()
    );
  }

  function show(job: Attempt, notice: SceneReviewNotice) {
    job.notice = { ...notice, pinId: job.notice.pinId };
    if (attempt === job && owns(job)) publish(job.notice);
  }

  function finish(
    job: Attempt,
    access: SceneApplyAccess,
    notice: SceneReviewNotice | null,
  ) {
    if (attempt !== job) return;
    attempt = undefined;
    if (owns(job))
      publish(
        owns(job, access) && notice
          ? { ...notice, pinId: job.notice.pinId }
          : null,
      );
  }

  async function reconcile(job: Attempt, access: SceneApplyAccess) {
    try {
      const outcome = owns(job, access) && (await job.read?.(access));
      if (
        attempt === job &&
        owns(job, access) &&
        outcome &&
        outcome !== "uncertain"
      ) {
        finish(
          job,
          access,
          outcome === "applied"
            ? { kind: "applied", text: "Scene proposal applied." }
            : {
                kind: "not-applied",
                text: "The proposal was not applied. Start a fresh review.",
              },
        );
        return;
      }
    } catch {
      // A stale or unavailable GET is not evidence that the Apply failed.
    }
    show(job, {
      kind: "uncertain",
      text: "Apply could not be verified. Refresh its status without applying again.",
    });
  }

  return {
    setEditor(access: SceneApplyAccess | undefined) {
      editor = access;
      // Guests cannot see or recover the attempt. A different authorized
      // editor starts with no inherited guard or outcome from this browser.
      if (attempt && editor && !owns(attempt)) attempt = undefined;
      publish(attempt && owns(attempt) ? attempt.notice : null);
    },
    isBlocked: () => !!attempt,
    async dispatch(
      pair: ReviewedScenePair,
      send: (pair: ReviewedScenePair) => Promise<CommentSceneDiffReceipt>,
      refresh: Refresh,
      access: SceneApplyAccess,
      stillReviewed: () => boolean,
    ) {
      if (
        attempt ||
        access !== editor ||
        pair.projectId !== access.projectId ||
        !access.isCurrent()
      )
        return;
      const job: Attempt = {
        owner: { projectId: access.projectId, subject: access.subject },
        running: true,
        notice: {
          kind: "pending",
          text: "Applying scene proposal…",
          pinId: pair.pinId,
        },
      };
      attempt = job;
      publish(job.notice);
      try {
        if (attempt !== job || !owns(job, access) || !stillReviewed()) {
          finish(job, access, null);
          return;
        }
        let acknowledged: CommentSceneDiffReceipt | undefined;
        try {
          acknowledged = await send(pair);
        } catch (error) {
          if (
            error instanceof ApiError &&
            [401, 403, 404, 409, 413, 422, 428, 503].includes(error.status)
          ) {
            finish(job, access, {
              kind: "rejected",
              text: `${error.message} The proposal was not applied. Start a fresh review.`,
              conflict: error.status === 409,
              pair: { etag: pair.etag, revision: pair.revision },
            });
            return "rejected" as const;
          }
        }
        if (attempt !== job) return;
        job.read = (editor) => refresh(pair, acknowledged, editor);
        await reconcile(job, access);
      } finally {
        job.running = false;
      }
    },
    async retryRefresh(access: SceneApplyAccess) {
      const job = attempt;
      if (!job?.read || job.running || access !== editor || !owns(job, access))
        return;
      job.running = true;
      show(job, { kind: "pending", text: "Refreshing Apply status…" });
      try {
        await reconcile(job, access);
      } finally {
        job.running = false;
      }
    },
  };
}
