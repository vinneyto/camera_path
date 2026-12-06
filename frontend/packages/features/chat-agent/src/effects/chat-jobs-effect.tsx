"use client";

import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useChatHistory } from "@camera-path/api/resources";
import { ChatJobUpdate } from "./chat-job-update";

export function ChatJobsEffect() {
  const { canEdit } = useAuth();
  const history = useChatHistory();
  if (!canEdit) return null;

  return (
    <>
      {history.data?.data
        .flatMap((message) => message.job_ids ?? [])
        .map((id) => (
          <ChatJobUpdate key={id} id={id} />
        ))}
    </>
  );
}
