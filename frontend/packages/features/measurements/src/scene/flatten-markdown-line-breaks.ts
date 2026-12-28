type MarkdownNode = {
  type: string;
  value?: unknown;
  children?: MarkdownNode[];
};

// A rendered text node can contain line breaks from source OR decoded entities.
// Collapse both before rendering, without mutating the saved Markdown source.
export function flattenMarkdownLineBreaks() {
  function visit(node: MarkdownNode): void {
    if (node.type === "text" && typeof node.value === "string") {
      node.value = node.value.replace(/[\r\n\u0085\u2028\u2029]+/g, " ");
    }
    node.children?.forEach(visit);
  }
  return visit;
}
