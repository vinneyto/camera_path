import Markdown, { type Components } from "react-markdown";
import type { ReactNode } from "react";
import { flattenMarkdownLineBreaks } from "./flatten-markdown-line-breaks";

// No anchors, images, forms or raw HTML are rendered. Link labels survive as
// inert text, while images (which have no children) and HTML are omitted.
const elements = ["p", "strong", "em", "ul", "ol", "li", "br", "code", "pre"];
const flatten = ({ children }: { children?: ReactNode }) => (
  <span>{children} </span>
);
const inline: Components = {
  p: flatten,
  ul: flatten,
  ol: flatten,
  li: flatten,
  pre: flatten,
  br: () => " ",
};
const singleLinePlugins = [flattenMarkdownLineBreaks];

export function SceneLabelMarkdown({
  text,
  singleLine,
}: {
  text: string;
  singleLine: boolean;
}) {
  return (
    <Markdown
      skipHtml
      allowedElements={elements}
      unwrapDisallowed
      components={singleLine ? inline : undefined}
      rehypePlugins={singleLine ? singleLinePlugins : undefined}
    >
      {text}
    </Markdown>
  );
}
