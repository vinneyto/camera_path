// Freezing a native Map does not freeze its entries. Keep the mutable backing
// map private and never pass it to consumers (including forEach callbacks).
export class PresentationTargetMap<Value> implements ReadonlyMap<
  string,
  Value
> {
  readonly #entries: Map<string, Value>;

  constructor(entries: Map<string, Value>) {
    this.#entries = entries;
  }

  get size() {
    return this.#entries.size;
  }
  get(key: string) {
    return this.#entries.get(key);
  }
  has(key: string) {
    return this.#entries.has(key);
  }
  entries() {
    return this.#entries.entries();
  }
  keys() {
    return this.#entries.keys();
  }
  values() {
    return this.#entries.values();
  }
  [Symbol.iterator]() {
    return this.entries();
  }
  forEach(
    callback: (
      value: Value,
      id: string,
      map: ReadonlyMap<string, Value>,
    ) => void,
    thisArg?: unknown,
  ) {
    this.#entries.forEach((value, id) =>
      callback.call(thisArg, value, id, this),
    );
  }
}
