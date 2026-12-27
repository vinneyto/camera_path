"use client";
import { useEffect, useRef, useState } from "react";
import { getProjectRevision } from "@camera-path/api/client/orval-fetch";
import { useProjectId } from "@camera-path/store";
import { useEditorActions } from "../../actions-provider";
import { useSceneWriteGuard } from "../../use-scene-write-guard";
import { useOnSceneWriteRetirement } from "../../use-on-scene-write-retirement";
import {
  useSceneObjectActions,
  type SceneObjectReview,
} from "./use-scene-object-actions";
import type {
  SceneObjectTransform,
  SceneObjectTransformDraft,
  SceneObjectTransformInteraction,
} from "@camera-path/types/scene-object-transform";

export function useSceneObjectTransform(nativeSceneRevision?: number) {
  const mutation = useSceneObjectActions();
  const projectId = useProjectId();
  const allowed = useSceneWriteGuard();
  const { setActiveTool, finishObjectTransform, captureSceneEditTool } =
    useEditorActions();
  type Draft = {
    id: string;
    saving: boolean;
    reviewed: boolean;
    basisRevision: number;
    ownsTool(): boolean;
  };
  const session = useRef<Draft | null>(null);
  const [preview, setPreview] = useState<SceneObjectTransformDraft | null>(
    null,
  );
  const [pending, setPending] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  useOnSceneWriteRetirement(() => {
    if (!session.current?.saving) session.current = null;
    setPreview(null);
    setReviewing(false);
  });
  useEffect(
    () => () => {
      const owned = session.current;
      session.current = null;
      if (owned?.ownsTool()) finishObjectTransform();
    },
    [finishObjectTransform],
  );
  function start(
    id: string,
    transform: SceneObjectTransform,
    reviewed: boolean,
  ) {
    if (!allowed() || session.current !== null) return null;
    setActiveTool("object-transform");
    const current = {
      id,
      saving: false,
      reviewed,
      // A TRS drag can also need an affine write under a nonuniform parent.
      basisRevision: nativeSceneRevision ?? getProjectRevision(projectId) ?? -1,
      ownsTool: captureSceneEditTool(),
    };
    session.current = current;
    setReviewing(reviewed);
    setError(null);
    setPreview({ id, transform });
    return current;
  }
  function update(current: Draft, transform: SceneObjectTransform) {
    if (
      allowed() &&
      session.current === current &&
      !current.saving &&
      current.ownsTool()
    )
      setPreview({ id: current.id, transform });
  }
  function discard(current: Draft) {
    if (session.current !== current) {
      // The reviewed lease releases its tool after validating the result.
      if (current.reviewed && current.ownsTool()) finishObjectTransform();
      return;
    }
    if (current.saving && !current.reviewed) return;
    // A revoked review no longer owns pixels or the tool. A dispatched write
    // still owns the mutation slot until canonical reconciliation completes.
    if (!current.saving) session.current = null;
    setPreview(null);
    setReviewing(false);
    if (current.ownsTool()) finishObjectTransform();
  }
  async function save(
    current: Draft,
    transform: SceneObjectTransform,
    review?: SceneObjectReview,
  ) {
    if (
      !allowed() ||
      session.current !== current ||
      current.saving ||
      !current.ownsTool()
    )
      throw new Error("This scene transform preview is no longer active.");
    const { id } = current;
    current.saving = true;
    setPending(true);
    setPreview({ id, transform });
    if (!review) finishObjectTransform();
    try {
      return await mutation.mutateAsync({
        type: "update",
        cloudId: id,
        changes: transform.local_matrix
          ? { local_matrix: transform.local_matrix }
          : {
              position: transform.position,
              quaternion: transform.quaternion,
              ...(review ? { scale: transform.scale } : {}),
            },
        review,
        affineBasisRevision: transform.local_matrix
          ? current.basisRevision
          : undefined,
      });
    } catch (reason) {
      if (session.current === current)
        setError(reason instanceof Error ? reason : new Error(String(reason)));
      throw reason;
    } finally {
      if (session.current === current) {
        session.current = null;
        if (!current.reviewed && current.ownsTool()) finishObjectTransform();
        setPreview(null);
        setPending(false);
        setReviewing(false);
      }
    }
  }
  function native(id: string) {
    const current = session.current;
    return current?.id === id && !current.reviewed ? current : null;
  }
  function beginReviewed(id: string, transform: SceneObjectTransform) {
    const current = start(id, transform, true);
    if (!current) throw new Error("Another transform is already active.");
    return {
      change: (value: SceneObjectTransform) => update(current, value),
      commit: (value: SceneObjectTransform, review: SceneObjectReview) =>
        save(current, value, review),
      cancel: () => discard(current),
    };
  }
  const interaction: SceneObjectTransformInteraction = {
    preview,
    pending: pending || reviewing,
    begin: (id, value) => {
      start(id, value, false);
    },
    change: (id, value) => {
      const current = native(id);
      if (current) update(current, value);
    },
    commit: (id, value) => {
      const current = native(id);
      if (current) void save(current, value).catch(() => discard(current));
    },
    cancel: (id) => {
      const current = native(id);
      if (current) discard(current);
    },
  };
  return { ...interaction, error, beginReviewed };
}
