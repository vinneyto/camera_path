// Match the backend's panorama subset before presenting an eligible After,
// including hidden panoramas which the renderer would otherwise not load.
export async function assertReviewPanorama(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, cache: "no-store" });
  if (!response.ok) throw new Error("The exact panorama file is unavailable.");
  const png = await response.arrayBuffer();
  const bytes = new DataView(png);
  const invalid = () =>
    new Error(
      "Choose an opaque RGB 2:1 panorama PNG, up to 4096 × 2048 pixels.",
    );
  if (
    bytes.byteLength < 33 ||
    bytes.byteLength > 20 * 1024 * 1024 ||
    bytes.getUint32(0) !== 0x89504e47 ||
    bytes.getUint32(4) !== 0x0d0a1a0a ||
    bytes.getUint32(12) !== 0x49484452
  )
    throw invalid();
  const width = bytes.getUint32(16);
  const height = bytes.getUint32(20);
  if (
    height < 1 ||
    width !== height * 2 ||
    width > 4096 ||
    bytes.getUint8(25) !== 2
  )
    throw invalid();
  for (let offset = 8; offset + 12 <= bytes.byteLength;) {
    const length = bytes.getUint32(offset);
    const chunk = bytes.getUint32(offset + 4);
    if (
      offset + 12 + length > bytes.byteLength ||
      chunk === 0x74524e53 ||
      chunk === 0x6163544c
    )
      throw invalid(); // tRNS or acTL
    if (chunk === 0x65584966) {
      // eXIf: reject transformations the renderer cannot preview as a panorama.
      const tiff = new DataView(png, offset + 8, length);
      if (length < 8) throw invalid();
      const little = tiff.getUint16(0) === 0x4949;
      if (
        (!little && tiff.getUint16(0) !== 0x4d4d) ||
        tiff.getUint16(2, little) !== 42
      )
        throw invalid();
      const directory = tiff.getUint32(4, little);
      if (directory + 2 > length) throw invalid();
      const count = tiff.getUint16(directory, little);
      if (directory + 2 + count * 12 > length) throw invalid();
      for (
        let entry = directory + 2;
        entry < directory + 2 + count * 12;
        entry += 12
      ) {
        if (
          tiff.getUint16(entry, little) === 274 &&
          (tiff.getUint16(entry + 2, little) !== 3 ||
            tiff.getUint32(entry + 4, little) !== 1 ||
            tiff.getUint16(entry + 8, little) !== 1)
        )
          throw invalid();
      }
    }
    offset += 12 + length;
  }
  signal.throwIfAborted();
  const decoded = await createImageBitmap(
    new Blob([png], { type: "image/png" }),
  );
  decoded.close();
  signal.throwIfAborted();
}
