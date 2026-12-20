import type { CommentFileUpload } from "@camera-path/types/api";

export function readCommentFile(
  file: File,
  filename: string,
): Promise<CommentFileUpload> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const fail = () => reject(new Error(`Could not read ${filename}.`));
    reader.onerror = reader.onabort = fail;
    reader.onload = () => {
      const data = reader.result;
      if (typeof data !== "string") return fail();
      const prefix = /^data:[^,]*;base64,/.exec(data);
      if (!prefix) return fail();
      resolve({ filename, content_base64: data.slice(prefix[0].length) });
    };
    reader.readAsDataURL(file);
  });
}
