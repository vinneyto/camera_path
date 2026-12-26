import { ApiError } from "@camera-path/api/client/orval-fetch";
import type {
  SceneProposalApplyRecovery,
  SceneReviewBase,
  SceneReviewNotice,
} from "@camera-path/store/editor-store";
import type {
  CommentSceneDiffReceipt,
  CommentProposalVersionReceipt,
  SceneObject,
} from "@camera-path/types/api";
import type { ScenePreviewAccess } from "./scene-preview-types";

export type ReviewedScenePair = Readonly<{
  projectId: string;
  pinId: string;
  etag: string;
  revision: number;
  objects: readonly SceneObject[];
}>;

export type SceneApplyAccess = ScenePreviewAccess &
  Readonly<{ subject: string; sessionId?: string }>;

export type ReviewedProposalVersion = ReviewedScenePair &
  Readonly<{ versionId: string; reviewToken: string }>;

type RefreshOutcome = "applied" | "not-applied" | "uncertain";
type Refresh<Pair, Receipt> = (
  pair: Pair,
  acknowledged: Receipt | undefined,
  access: SceneApplyAccess,
  onVerifiedApply?: (base: SceneReviewBase) => void,
) => Promise<RefreshOutcome>;
type Target = Pick<ReviewedProposalVersion, "pinId" | "versionId">;

type Attempt = {
  owner: Pick<SceneApplyAccess, "projectId" | "subject">;
  notice: SceneReviewNotice;
  running: boolean;
  acknowledged: boolean;
  read?: (access: SceneApplyAccess) => Promise<RefreshOutcome>;
};

export function createCommentSceneApply(
  publish: (notice: SceneReviewNotice | null) => void,
  publishRecovery: (
    entries: readonly SceneProposalApplyRecovery[],
  ) => void = () => {},
  publishRecovered: (notice: SceneReviewNotice) => void = publish,
) {
  let attempt: Attempt | undefined;
  let editor: SceneApplyAccess | undefined;
  // Park only exact version attempts. The manual path still owns its existing
  // staged-render handoff, which serializes Apply until canonical takeover.
  const parked = new Map<string, Attempt>();
  const key = ({ pinId, versionId }: Target) =>
    JSON.stringify([pinId, versionId]);

  function owns(job: Attempt, access = editor) {
    return (
      access === editor &&
      access?.projectId === job.owner.projectId &&
      access.subject === job.owner.subject &&
      !access.signal.aborted &&
      access.isCurrent()
    );
  }

  function reportRecovery() {
    publishRecovery(
      [...parked.values()].flatMap((job) => {
        const { pinId, versionId } = job.notice;
        return owns(job) && pinId && versionId
          ? [
              {
                pinId,
                versionId,
                acknowledged: job.acknowledged,
                refreshing: job.running,
              },
            ]
          : [];
      }),
    );
  }

  function show(job: Attempt, notice: SceneReviewNotice) {
    job.notice = {
      ...notice,
      pinId: job.notice.pinId,
      versionId: job.notice.versionId,
    };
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
        notice && owns(job, access)
          ? {
              ...notice,
              pinId: job.notice.pinId,
              versionId: job.notice.versionId,
            }
          : null,
      );
  }

  function resultNotice(
    outcome: Exclude<RefreshOutcome, "uncertain">,
  ): SceneReviewNotice {
    return outcome === "applied"
      ? { kind: "applied", text: "Scene proposal applied." }
      : {
          kind: "not-applied",
          text: "The proposal was not applied. Start a fresh review.",
        };
  }

  async function reconcile(job: Attempt, access: SceneApplyAccess) {
    try {
      if (owns(job, access) && job.read) return await job.read(access);
    } catch {
      // A stale or unavailable GET is not evidence that the Apply failed.
    }
    return "uncertain" as const;
  }

  async function refreshActive(job: Attempt, access: SceneApplyAccess) {
    const outcome = await reconcile(job, access);
    if (attempt !== job) return;
    if (outcome !== "uncertain" && owns(job, access)) {
      finish(job, access, resultNotice(outcome));
      return;
    }
    const { pinId, versionId } = job.notice;
    if (pinId && versionId) {
      parked.set(key({ pinId, versionId }), job);
      attempt = undefined;
      if (owns(job)) publish(null);
    } else {
      show(job, {
        kind: "uncertain",
        text: "Apply could not be verified. Refresh its status without applying again.",
      });
    }
  }

  async function dispatch<
    Pair extends ReviewedScenePair & { versionId?: string },
    Receipt,
  >(
    pair: Pair,
    send: (pair: Pair) => Promise<Receipt>,
    refresh: Refresh<Pair, Receipt>,
    access: SceneApplyAccess,
    stillReviewed: () => boolean,
  ) {
    if (
      attempt ||
      (pair.versionId &&
        parked.has(key({ pinId: pair.pinId, versionId: pair.versionId }))) ||
      access !== editor ||
      pair.projectId !== access.projectId ||
      !access.isCurrent()
    )
      return;
    const job: Attempt = {
      owner: { projectId: access.projectId, subject: access.subject },
      running: true,
      acknowledged: false,
      notice: {
        kind: "pending",
        text: "Applying scene proposal…",
        pinId: pair.pinId,
        versionId: pair.versionId,
      },
    };
    attempt = job;
    publish(job.notice);
    try {
      if (attempt !== job || !owns(job, access) || !stillReviewed()) {
        finish(job, access, null);
        return;
      }
      let acknowledged: Receipt | undefined;
      try {
        acknowledged = await send(pair);
      } catch (error) {
        if (
          error instanceof ApiError &&
          ([401, 403, 404, 409, 413, 422, 428].includes(error.status) ||
            (!pair.versionId && error.status === 503))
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
      job.acknowledged = acknowledged !== undefined;
      job.read = (editor) => refresh(pair, acknowledged, editor);
      await refreshActive(job, access);
    } finally {
      job.running = false;
      if (job.notice.versionId) reportRecovery();
    }
  }

  return {
    setEditor(access: SceneApplyAccess | undefined) {
      editor = access;
      // Sign-out hides reads and outcomes. Only the same editor in the same
      // project can resume them, using the new session's GET authority.
      if (editor) {
        if (attempt && !owns(attempt)) attempt = undefined;
        for (const [id, job] of parked) if (!owns(job)) parked.delete(id);
      }
      publish(attempt && owns(attempt) ? attempt.notice : null);
      reportRecovery();
    },
    isBlocked: () => !!attempt,
    hasUnresolvedVersion: (target: Target) => parked.has(key(target)),
    dispatch: dispatch<ReviewedScenePair, CommentSceneDiffReceipt>,
    dispatchVersion: dispatch<
      ReviewedProposalVersion,
      CommentProposalVersionReceipt
    >,
    async retryRefresh(access: SceneApplyAccess, target?: Target) {
      const id = target && key(target);
      const job = id ? parked.get(id) : attempt;
      if (!job?.read || job.running || !owns(job, access)) return;
      job.running = true;
      if (id) reportRecovery();
      else show(job, { kind: "pending", text: "Refreshing Apply status…" });
      try {
        if (!id) await refreshActive(job, access);
        else {
          const outcome = await reconcile(job, access);
          if (
            parked.get(id) !== job ||
            !owns(job, access) ||
            outcome === "uncertain"
          )
            return;
          parked.delete(id);
          // Do not replace another Apply's pending/rejection notice.
          if (!attempt)
            publishRecovered({ ...resultNotice(outcome), ...target });
        }
      } finally {
        job.running = false;
        if (id) reportRecovery();
      }
    },
  };
}
