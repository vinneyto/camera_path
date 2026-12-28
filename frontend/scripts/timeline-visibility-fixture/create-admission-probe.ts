import { flushSync } from "react-dom";
import type { QueryClient } from "@tanstack/react-query";
import type { useEditorActions } from "@camera-path/actions";
import {
  getGetProjectQueryKey,
  getListSceneObjectsQueryKey,
} from "@camera-path/api/client/generated/client";
import { rememberProjectRevision } from "@camera-path/api/client/orval-fetch";
import { projectKeys } from "@camera-path/api/project/project-keys";
import type { EditorStoreApi } from "@camera-path/store/editor-store";
import type { CommentSceneProposal, SceneObject } from "@camera-path/types/api";

const pin = { kind: "comment", id: "apply-pin" } as const;
const peer = { kind: "comment", id: "peer-pin" } as const;

export function createAdmissionProbe({
  admission,
  actions,
  client,
  initialObjects,
  objects,
  projectId,
  source,
  store,
  shown,
  readNative,
}: {
  admission: string;
  actions: ReturnType<typeof useEditorActions>;
  client: QueryClient;
  initialObjects: SceneObject[];
  objects: SceneObject[];
  projectId: string;
  source: (mode: "initial" | "exit", revision: number) => void;
  store: EditorStoreApi;
  shown: () => object | undefined;
  readNative: () => object;
}) {
  let applySends = 0;
  let acknowledged: object | undefined;
  const dispose = store.subscribe((state, previous) => {
    if (previous.sceneApplyHandoff && !state.sceneApplyHandoff)
      acknowledged = readNative();
  });
  const applyProposal: CommentSceneProposal = {
    pin_id: pin.id,
    pin_ids: [pin.id],
    proposal_id: "apply-proposal",
    state: "draft",
    revision: 1,
    receipt: null,
    operations:
      admission === "exit" || admission === "off"
        ? ["target", "child", "parent"].map((object_id) => ({
            op: "delete_model",
            object_id,
          }))
        : [{ op: "set_viewport_background", changes: { dark: "#472233" } }],
  };
  const peerProposal: CommentSceneProposal = {
    ...applyProposal,
    pin_id: peer.id,
    pin_ids: [peer.id],
    proposal_id: "peer-proposal",
    operations: [
      { op: "set_viewport_background", changes: { light: "#360033" } },
    ],
  };
  return {
    dispose,
    read() {
      const { pendingScenePreview: pending, sceneApplyHandoff: handoff } =
        store.getState();
      return {
        authority: !!actions.getSceneReviewEditor(projectId),
        rendered: pending?.rendered,
        before: !!pending?.before,
        shown: !!shown(),
        held: !!handoff,
        staged: !!handoff?.successor,
        showingSuccessor: !!handoff?.successor && shown() === handoff.successor,
        eligiblePeer:
          !!pending &&
          !!actions.getPendingReviewedPair(pending.presentation, peer),
        applySends,
        acknowledged,
        native: readNative(),
      };
    },
    publish() {
      flushSync(() => {
        const access = actions.getSceneReviewEditor(projectId);
        if (!access) throw new Error("Missing fixture editor lease");
        client.setQueryData(projectKeys.commentPins(projectId), {
          data: [pin, peer],
          status: 200,
          headers: new Headers({ ETag: '"7"' }),
        });
        actions.selectMobilePoint(pin);
        if (
          !actions.providePendingScenePreview(
            { objects: initialObjects, etag: '"7"' },
            {
              scene_revision: 7,
              protected_object_ids: [],
              proposals: [applyProposal],
            },
            new Map(),
            access,
          )
        )
          throw new Error("Fixture discovery could not bind to r7");
        if (admission !== "show")
          actions.setPendingScenePreviewSide(pin, "before");
      });
    },
    async apply() {
      const access = actions.getSceneReviewEditor(projectId);
      const preview = store.getState().pendingScenePreview;
      if (!access || !preview?.before)
        throw new Error("Missing exact reviewed Before");
      // Synthetic transport only; the dispatch, hold, and acknowledgment use the
      // production actions and actual native renderer. No fixture POST is made.
      await actions.dispatchPendingSceneApply(
        preview.presentation,
        pin,
        async () => {
          applySends++;
          return {
            revision: 1,
            reviewed_scene_revision: 7,
            applied_scene_revision: 8,
          };
        },
        async (pair, _ack, _editor, verify) => {
          if (!verify)
            throw new Error("The Apply never held a rendered Before");
          const saved =
            admission === "show-successor" ? objects : [...pair.objects];
          const headers = new Headers({ ETag: '"8"' });
          flushSync(() => {
            rememberProjectRevision(projectId, 8);
            client.setQueryData(getListSceneObjectsQueryKey(projectId), {
              data: saved,
              status: 200,
              headers,
            });
            client.setQueryData(getGetProjectQueryKey(projectId), {
              data: {
                id: projectId,
                revision: 8,
                viewport_appearance: pair.appearance,
              },
              status: 200,
              headers,
            });
            source(admission === "off" ? "exit" : "initial", 8);
            actions.selectMobilePoint(peer);
            const base = {
              objects: saved,
              etag: '"8"',
              appearance: pair.appearance,
            };
            if (
              !actions.providePendingScenePreview(
                base,
                {
                  scene_revision: 8,
                  protected_object_ids: [],
                  proposals: [peerProposal],
                },
                new Map(),
                access,
              )
            )
              throw new Error("Fixture discovery could not bind to r8");
            verify(base);
          });
          return "applied";
        },
        access,
      );
      if (applySends !== 1)
        throw new Error(`Expected one fixture Apply, got ${applySends}`);
    },
  };
}
