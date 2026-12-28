"use client";
import { useState } from "react";

type SecondsKey = { id: string; time_seconds: number };
export type SecondsKeySave = { revision: number; onSaved: () => void };

type Draft<Key, Fields> = {
  revision: number;
  keys: readonly Key[];
  selected?: string;
  changes: Partial<Fields>;
  retired?: boolean;
};

/** A form owns the reviewed revision and the key it was editing, not its time slot in a later list. */
export function useSecondsKeyDraft<
  Key extends SecondsKey,
  Fields extends { time: string },
>(
  revision: number,
  keys: readonly Key[] | undefined,
  defaults: Fields,
  readKey: (key: Key) => Fields,
) {
  const [draft, setDraft] = useState<Draft<Key, Fields> | null>(null);
  const base = draft?.selected
    ? draft.keys.find((key) => key.id === draft.selected)
    : draft?.keys.find(
        (key) => key.time_seconds === Number(draft.changes.time),
      );
  const baseline = base ? readKey(base) : defaults;
  const values = { ...baseline, ...draft?.changes };
  const time = values.time !== "" ? Number(values.time) : NaN;
  const latest = base && keys?.find((key) => key.id === base.id);
  const occupied =
    keys?.some((key) => key.time_seconds === time && key.id !== base?.id) ??
    false;
  const stale = draft !== null && draft.revision !== revision;
  const replaced = stale && (!keys || (base ? !latest : occupied));
  const retired = draft?.retired === true || replaced;
  const dirty = Boolean(draft && Object.keys(draft.changes).length);
  const canSave =
    draft !== null &&
    keys !== undefined &&
    !stale &&
    !retired &&
    !occupied &&
    time >= 0 &&
    Number.isFinite(time);

  // Once a committed list showed a deletion/replacement, a later refresh
  // reusing that ID or timestamp does not revive editing authority.
  if (draft && !draft.retired && replaced)
    setDraft({ ...draft, retired: true });

  return {
    values,
    active: draft !== null,
    locked: stale || retired,
    canSave,
    selectedId: base?.id,
    notice: retired
      ? "The edited key or track was removed or replaced. Your draft is still here."
      : stale
        ? "The saved timeline changed. Review the latest values before saving your draft."
        : occupied
          ? "Another key already uses this time."
          : null,
    select(key: Key) {
      if (!keys || stale || retired || dirty) return;
      setDraft({ revision, keys, selected: key.id, changes: {} });
    },
    change<Field extends keyof Fields>(field: Field, value: Fields[Field]) {
      if (!keys || stale || retired) return;
      setDraft((current) => {
        const changes: Partial<Fields> = Object.assign({}, current?.changes);
        changes[field] = value;
        return { ...(current ?? { revision, keys }), changes };
      });
    },
    rebase:
      draft && revision > draft.revision && !retired && keys
        ? () => {
            const changes = { ...draft.changes };
            // Entering an existing key's displayed time chose that key. An
            // unchanged time must not undo an intervening move of the same key.
            if (base && time === base.time_seconds) delete changes.time;
            for (const field in changes) {
              if (changes[field] === baseline[field]) delete changes[field];
            }
            setDraft({ revision, keys, selected: base?.id, changes });
          }
        : undefined,
    discard: () => setDraft(null),
    prepareSave():
      | (SecondsKeySave & { id: string; time: number; base: Key | undefined })
      | null {
      if (!draft || !canSave) return null;
      return {
        id: base?.id ?? crypto.randomUUID(),
        time,
        base,
        revision: draft.revision,
        // A successful insert can occupy this slot in the refreshed list
        // before the receipt settles. Clear only the exact submitted edits,
        // even if that refresh marked them retired in the meantime.
        onSaved: () =>
          setDraft((current) =>
            current?.changes === draft.changes ? null : current,
          ),
      };
    },
  };
}
