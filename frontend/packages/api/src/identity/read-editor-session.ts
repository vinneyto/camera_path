import type { SessionResponse } from "@camera-path/types/api";
import type { QueryClient } from "@tanstack/react-query";
import { editorSessionQueryKey } from "./editor-session-query-key";

/** Use the exact successful editor-only session result as the session stamp. */
export function readEditorSession(client: QueryClient) {
  const state = client.getQueryState<SessionResponse | null>(
    editorSessionQueryKey,
  );
  return state?.status === "success" &&
    state.data?.user_id &&
    state.data.username
    ? state.data
    : undefined;
}
