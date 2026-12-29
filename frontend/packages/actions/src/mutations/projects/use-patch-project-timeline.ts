"use client";
import {
  getEditorSession,
  patchProjectTimeline,
} from "@camera-path/api/client/generated/client";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { PROJECT_TIMELINE_SESSION_HEADER } from "@camera-path/api/identity/project-timeline-session";
import { invalidateProjectResource } from "@camera-path/api/project/invalidate-project-resource";
import { readProjectTimelineCapability } from "@camera-path/api/project/read-project-timeline-capability";
import { projectTimelineCapabilityKey } from "@camera-path/api/project/use-project-timeline-capability";
import { useProjectId } from "@camera-path/store";
import type { ProjectTimelinePatch } from "@camera-path/types/api";
import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useSceneWriteMutation } from "../../use-scene-write-mutation";

type TimelineSave = { revision: number; patch: ProjectTimelinePatch };

export function usePatchProjectTimeline() {
  const projectId = useProjectId();
  const client = useQueryClient();
  const { editorSettingsAuth } = useAuth();
  const authority = useSyncExternalStore(
    editorSettingsAuth.subscribe,
    editorSettingsAuth.read,
    editorSettingsAuth.read,
  );
  // Identity, not the project ID alone, retires callbacks across A → B → A.
  const scope = useMemo(() => ({ projectId }), [projectId]);
  const mounted = useRef<{ scope: typeof scope } | null>(null);
  useLayoutEffect(() => {
    mounted.current = { scope };
    return () => {
      mounted.current = null;
    };
  }, [scope]);

  function capture(input: TimelineSave) {
    const lifetime = mounted.current;
    return {
      ...input,
      projectId,
      sessionId: authority.kind === "editor" ? authority.sessionId : null,
      isCurrent: () =>
        lifetime?.scope === scope &&
        mounted.current === lifetime &&
        editorSettingsAuth.read() === authority,
    };
  }

  const mutation = useSceneWriteMutation({
    writeScope: "trajectory",
    mutationFn: async (
      attempt: ReturnType<typeof capture>,
      _context,
      assertAllowed,
    ) => {
      const { projectId, sessionId, revision, patch } = attempt;
      const retired = () =>
        new Error(
          "This timeline save is no longer active. Review the timeline before saving again.",
        );
      function assertCurrent() {
        assertAllowed();
        if (!sessionId || !attempt.isCurrent()) throw retired();
      }
      assertCurrent();
      const supported = await readProjectTimelineCapability();
      assertCurrent();
      if (!supported) {
        client.setQueryData(projectTimelineCapabilityKey, false);
        throw new Error(
          "This API does not support seconds timeline authoring.",
        );
      }
      for (const field of [
        "fade_in_tracks",
        "drop_in_tracks",
        "explode_tracks",
      ] as const) {
        if (!(field in patch)) continue;
        const effectSupported = await readProjectTimelineCapability(
          undefined,
          field,
        );
        assertCurrent();
        if (!effectSupported)
          throw new Error(`This API does not support ${field} authoring.`);
      }
      // The HttpOnly cookie can be replaced in another tab without updating
      // this tab's auth cache. Read its current server-validated identity.
      const session = await getEditorSession();
      assertCurrent();
      const verifiedSessionId = session.data?.session_id;
      if (
        session.status !== 200 ||
        !verifiedSessionId ||
        verifiedSessionId !== sessionId
      )
        throw retired();
      return patchProjectTimeline(projectId, patch, {
        headers: {
          "If-Match": `"${revision}"`,
          [PROJECT_TIMELINE_SESSION_HEADER]: verifiedSessionId,
        },
      });
    },
    onSettled: (_data, _error, attempt) => {
      if (attempt.isCurrent())
        return invalidateProjectResource(client, attempt.projectId, "all");
    },
  });
  return {
    isPending: mutation.isPending,
    error: mutation.error,
    mutate: (input: TimelineSave, onSaved?: () => void) => {
      const attempt = capture(input);
      mutation.mutate(attempt, {
        onSuccess: () => {
          if (attempt.isCurrent()) onSaved?.();
        },
      });
    },
    mutateAsync: (input: TimelineSave) => mutation.mutateAsync(capture(input)),
  };
}
