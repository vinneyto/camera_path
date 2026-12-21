import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import type { SessionResponse } from "@camera-path/types/api";
import type { QueryClient } from "@tanstack/react-query";

export function readEditorUserId(client: QueryClient) {
  const state = client.getQueryState<SessionResponse | null>(
    editorSessionQueryKey,
  );
  return state?.status === "success" && state.data?.username
    ? state.data.user_id || null
    : null;
}
