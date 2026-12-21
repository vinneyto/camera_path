import type {
  DesktopCommentSelection,
  MobilePointSelection,
} from "@camera-path/types/editor-state";

type Draft = Extract<
  DesktopCommentSelection | MobilePointSelection,
  { kind: "surface" }
>;
type Send = () => Promise<void>;

/** A bridge call may send only through the composer mounted for its exact draft. */
export class ViewportCommentComposer {
  private current?: { draft: Draft; send: Send };
  private guards = new WeakMap<Draft, () => void>();
  private generation = 0;
  private readonly ownerRetirement = new Set<() => void>();

  get ownerGeneration() {
    return this.generation;
  }

  /** Browser draft authority and recovery must not cross editor identities. */
  retireOwner() {
    this.generation++;
    this.guards = new WeakMap();
    this.current = undefined;
    for (const listener of this.ownerRetirement) listener();
  }

  observeOwnerRetirement(listener: () => void) {
    this.ownerRetirement.add(listener);
    return () => {
      this.ownerRetirement.delete(listener);
    };
  }

  bindDraft(draft: Draft, assertWritable: () => void) {
    this.guards.set(draft, assertWritable);
  }

  connect(draft: Draft, send: Send) {
    const connection = { draft, send };
    this.current = connection;
    return () => {
      if (this.current === connection) this.current = undefined;
    };
  }

  private requireDraft(draft: Draft) {
    const guard = this.guards.get(draft);
    if (!guard) throw new Error("This comment draft is no longer active.");
    guard();
    const connection = this.current;
    if (connection?.draft !== draft)
      throw new Error("This comment draft's composer is not mounted.");
    return connection;
  }

  captureDraftDispatch(draft: Draft) {
    const connection = this.requireDraft(draft);
    return () => {
      if (this.requireDraft(draft) !== connection)
        throw new Error("This comment draft's composer is no longer active.");
    };
  }

  async submit(draft: Draft) {
    await this.requireDraft(draft).send();
  }
}
