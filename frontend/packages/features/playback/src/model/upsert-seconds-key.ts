export function upsertSecondsKey<
  Key extends { id: string; time_seconds: number },
>(keys: readonly Key[], key: Key): Key[] {
  const previous = keys.find(
    (candidate) => candidate.time_seconds === key.time_seconds,
  );
  return [
    ...keys.filter((candidate) => candidate !== previous),
    { ...key, id: previous?.id ?? key.id },
  ].sort((a, b) => a.time_seconds - b.time_seconds);
}
