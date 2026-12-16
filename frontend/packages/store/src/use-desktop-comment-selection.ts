"use client";

import { readDesktopCommentSelection } from "./read-desktop-comment-selection";
import { useEditorStore } from "./store-provider";

export function useDesktopCommentSelection() {
  return useEditorStore(readDesktopCommentSelection);
}
