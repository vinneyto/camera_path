import { useRef, useState } from "react";

export function useCommentDraftRevision() {
  const [version, setVersion] = useState(() => Symbol());
  const latest = useRef(version);

  return {
    version,
    change() {
      // The next render owns the new version. Receipts delivered before then
      // still see that an input event has already invalidated the old one.
      latest.current = Symbol();
      setVersion(latest.current);
    },
    isCurrent: (sent: symbol | undefined) => latest.current === sent,
    hasUnrenderedEdits: () => latest.current !== version,
  };
}
