"use client";

import { useEditorActions } from "@camera-path/actions";
import { useCommentPins } from "@camera-path/api/resources/use-comment-pins";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useEditorStoreApi, type EditorState } from "@camera-path/store";
import { useParams, usePathname, useRouter } from "next/navigation";
import { useEffectEvent, useLayoutEffect, useRef } from "react";

/** Ordinary project route ↔ its existing saved selection and frame owners. */
export function ProjectCommentRoute({ projectId }: { projectId: string }) {
  const params = useParams<{ projectId: string; commentId?: string }>();
  const pinId = params.projectId === projectId ? params.commentId : undefined;
  const pathname = usePathname();
  const router = useRouter();
  const mobile = useMobileScene();
  const store = useEditorStoreApi();
  const { applyCommentRouteSelection } = useEditorActions();
  const pins = useCommentPins(pinId !== undefined);
  const resolvedPin =
    !pins.isError &&
    pins.data?.status === 200 &&
    pins.data.data.some(({ id }) => id === pinId)
      ? pinId
      : undefined;
  const applyingRoute = useRef(false);
  const pendingHref = useRef<string | null>(null);

  // Subscribe to changes, not renders: opening a marker and completing a saved
  // draft already update the editor synchronously. Keep that identity intact.
  const onSelection = useEffectEvent(
    (state: EditorState, before: EditorState) => {
      // On popstate, the address changes before React commits the router.
      // Retired actions from the outgoing view must not replace that entry.
      if (
        applyingRoute.current ||
        params.projectId !== projectId ||
        window.location.pathname !== pathname
      )
        return;
      const read = (snapshot: EditorState) => {
        const target = mobile
          ? snapshot.mobilePointSelection
          : snapshot.sceneInteraction.selectedTarget;
        return target?.kind === "comment" ? target.id : null;
      };
      const next = read(state);
      const previous = read(before);
      if (next === previous) return;
      const bare = `/projects/${encodeURIComponent(projectId)}`;
      const commentHref = (id: string) =>
        `${bare}/comment/${encodeURIComponent(id)}`;
      // Route state can commit before saved selection reaches the new panel.
      // A late close of the outgoing pin is not a request to close that route.
      if (
        next === null &&
        previous !== null &&
        (pendingHref.current === null
          ? pinId !== previous
          : pendingHref.current !== commentHref(previous))
      )
        return;
      const href = next === null ? bare : commentHref(next);
      if (href === (pendingHref.current ?? pathname)) return;
      pendingHref.current = href === pathname ? null : href;
      router.push(href, { scroll: false });
    },
  );
  useLayoutEffect(
    () => store.subscribe((state, before) => onSelection(state, before)),
    [store],
  );

  const reconcileRoute = useEffectEvent(() => {
    // A regular pick stays selected while its Flight is pending. After Back or
    // Forward, wait for Next if its committed route still describes the old entry.
    if (pendingHref.current !== null || window.location.pathname !== pathname)
      return;
    const state = store.getState();
    const selected = mobile
      ? state.mobilePointSelection
      : state.sceneInteraction.selectedTarget;
    // A successful initial send can update selection before the refreshed pin
    // list arrives. Don't retire that exact saved handoff during the read.
    if (
      pins.isFetching &&
      selected?.kind === "comment" &&
      selected.id === pinId &&
      !resolvedPin
    )
      return;
    applyingRoute.current = true;
    try {
      applyCommentRouteSelection(resolvedPin ?? null, mobile);
    } finally {
      applyingRoute.current = false;
    }
  });

  useLayoutEffect(() => {
    // Next commits an ordinary push by changing the pathname. An actual
    // traversal also retires it, even between two entries for the same URL.
    pendingHref.current = null;
  }, [pathname]);
  useLayoutEffect(() => {
    const onPopState = () => {
      pendingHref.current = null;
      reconcileRoute();
    };
    window.addEventListener("popstate", onPopState, true);
    return () => window.removeEventListener("popstate", onPopState, true);
  }, []);
  useLayoutEffect(() => {
    reconcileRoute();
  }, [
    applyCommentRouteSelection,
    mobile,
    pathname,
    pinId,
    pins.isFetching,
    resolvedPin,
    store,
  ]);

  return null;
}
