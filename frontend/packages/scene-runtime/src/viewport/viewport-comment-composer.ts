import type {
  DesktopCommentSelection,
  MobilePointSelection,
} from "@camera-path/types/editor-state";

type Draft = Extract<
  DesktopCommentSelection | MobilePointSelection,
  { kind: "surface" }
>;
type Send = (assertDispatch: () => void) => Promise<void>;

/** A bridge call may send only through the composer mounted for its exact draft. */
export class ViewportCommentComposer {
  private current?: { draft: Draft; send: Send };

  connect(draft: Draft, send: Send) {
    const connection = { draft, send };
    this.current = connection;
    return () => {
      if (this.current === connection) this.current = undefined;
    };
  }

  async submit(draft: Draft, assertDraft: () => void) {
    assertDraft();
    const connection = this.current;
    if (connection?.draft !== draft)
      throw new Error("This comment draft's composer is not mounted.");
    await connection.send(() => {
      assertDraft();
      if (this.current !== connection)
        throw new Error("This comment draft's composer is no longer active.");
    });
  }
}
