import { useRef, useState } from "react";

export function useCommentDraftRevision() {
  const [version, setVersion] = useState(() => Symbol());
  const latest = useRef(version);
  const latestText = useRef(version);

  return {
    version,
    change(field?: "text") {
      // The next render owns the new version. Receipts delivered before then
      // still see that an input event has already invalidated the old one.
      latest.current = Symbol();
      if (field === "text") latestText.current = latest.current;
      setVersion(latest.current);
    },
    textVersion: () => latestText.current,
    isCurrent: (sent: symbol | undefined) => latest.current === sent,
    hasUnrenderedEdits: () => latest.current !== version,
  };
}
