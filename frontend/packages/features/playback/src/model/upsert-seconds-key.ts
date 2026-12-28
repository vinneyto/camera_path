export function upsertSecondsKey<
  Key extends { id: string; time_seconds: number },
>(keys: readonly Key[], key: Key): Key[] {
  return [...keys.filter((candidate) => candidate.id !== key.id), key].sort(
    (a, b) => a.time_seconds - b.time_seconds,
  );
}
