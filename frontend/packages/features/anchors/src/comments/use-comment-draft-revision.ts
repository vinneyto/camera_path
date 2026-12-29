import { useRef, useState } from "react";

export function useCommentDraftRevision() {
  const [version, setVersion] = useState(() => Symbol());
  const [composerId] = useState(() => Symbol());
  const latest = useRef(version);
  const latestText = useRef(version);
  const latestProjectLink = useRef(version);

  return {
    version,
    composerId,
    change(...fields: ("text" | "projectLink")[]) {
      // The next render owns the new version. Receipts delivered before then
      // still see that an input event has already invalidated the old one.
      latest.current = Symbol();
      if (fields.includes("text")) latestText.current = latest.current;
      if (fields.includes("projectLink"))
        latestProjectLink.current = latest.current;
      setVersion(latest.current);
    },
    textVersion: () => latestText.current,
    projectLinkVersion: () => latestProjectLink.current,
    isCurrent: (sent: symbol | undefined) => latest.current === sent,
    hasUnrenderedEdits: () => latest.current !== version,
  };
}
