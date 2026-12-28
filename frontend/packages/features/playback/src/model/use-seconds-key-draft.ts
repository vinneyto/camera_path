"use client";
import { useState } from "react";

type SecondsKey = { id: string; time_seconds: number };
export type SecondsKeySave = { revision: number; onSaved: () => void };

type Draft<Key, Fields> = {
  revision: number;
  keys: readonly Key[];
  // undefined: still entering Time; null: explicitly editing a new key.
  sourceId?: string | null;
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
  function keyAtEnteredTime(current: Draft<Key, Fields>) {
    const entered = current.changes.time;
    return entered
      ? current.keys.find((key) => key.time_seconds === Number(entered))
      : undefined;
  }
  function bindTime(current: Draft<Key, Fields>) {
    const entered = current.changes.time;
    const time = entered ? Number(entered) : NaN;
    if (current.sourceId !== undefined || !Number.isFinite(time) || time < 0)
      return current;
    return { ...current, sourceId: keyAtEnteredTime(current)?.id ?? null };
  }
  const sourceId = draft?.sourceId;
  const source =
    typeof sourceId === "string"
      ? draft?.keys.find((key) => key.id === sourceId)
      : undefined;
  const base =
    draft && sourceId === undefined ? keyAtEnteredTime(draft) : source;
  const baseline = base ? readKey(base) : defaults;
  const values = { ...baseline, ...draft?.changes };
  const time = values.time !== "" ? Number(values.time) : NaN;
  const occupied =
    keys?.some((key) => key.time_seconds === time && key.id !== base?.id) ??
    false;
  const stale = draft !== null && draft.revision !== revision;
  // A numeric prefix can preview a key, but only confirmed edits own a key or slot.
  const replaced =
    stale &&
    (!keys ||
      (typeof sourceId === "string" &&
        !keys.some((key) => key.id === sourceId)) ||
      (sourceId === null && occupied));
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
      setDraft({ revision, keys, sourceId: key.id, changes: {} });
    },
    confirmTime() {
      // Clicking Rebase moves focus off Time while the draft is still stale.
      if (!stale && !retired)
        setDraft((current) =>
          current && current.revision === revision && !current.retired
            ? bindTime(current)
            : current,
        );
    },
    change<Field extends keyof Fields>(field: Field, value: Fields[Field]) {
      if (!keys || stale || retired) return;
      setDraft((current) => {
        const changes: Partial<Fields> = Object.assign({}, current?.changes);
        changes[field] = value;
        const next = { ...(current ?? { revision, keys }), changes };
        // A non-Time edit uses the values shown for the complete timestamp.
        // Treat digit prefixes as previews until blur, edit or submission.
        return field === "time" ? next : bindTime(next);
      });
    },
    rebase:
      draft && revision > draft.revision && !retired && keys
        ? () => {
            const changes = { ...draft.changes };
            // Rebase reviews a revision, not an unfinished Time entry.
            if (draft.sourceId !== undefined) {
              // An unchanged time must not undo an intervening move of the same key.
              if (source && time === source.time_seconds) delete changes.time;
              for (const field in changes) {
                if (changes[field] === baseline[field]) delete changes[field];
              }
            }
            setDraft({ ...draft, revision, keys, changes });
          }
        : undefined,
    discard: () => setDraft(null),
    prepareSave():
      | (SecondsKeySave & { id: string; time: number; base: Key | undefined })
      | null {
      if (!draft || !canSave) return null;
      // Enter can submit while Time still has focus. Pin even if the request
      // later fails, so a subsequent move cannot select another saved key.
      if (draft.sourceId === undefined)
        setDraft((current) => (current === draft ? bindTime(draft) : current));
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
