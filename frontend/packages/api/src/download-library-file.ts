export async function downloadLibraryFile(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`Could not download the model (${response.status})`);
  }
  return response.arrayBuffer();
}
