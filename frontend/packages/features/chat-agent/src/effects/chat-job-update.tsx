"use client";

import { useChatJobResults } from "@camera-path/actions";
import { useJobResource } from "@camera-path/api/resources";

export function ChatJobUpdate({ id }: { id: string }) {
  const { data } = useJobResource(id);
  useChatJobResults(data?.status === 200 ? data.data : undefined);
  return null;
}
