// Pasted images go to the attachments folder beside the daily notes in Google
// Drive, and the note embeds each as ![[name]], as Obsidian does. A pasted
// image waits in memory until Save uploads it, and the editor shows the pasted
// file meanwhile.
import { requestJSON } from "#/core/http";
import { loggerImageURL, type LoggerImageUpload, type LoggerImageUploadRequest } from "./contract";

const pasted = new Map<string, Blob>();
const waiting = new Set<string>();
const NAME_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

// The note's date and six random letters and digits, such as
// "2026-12-23-k3f9q2.png", that `taken` doesn't have.
export function newImageName(date: string, type: string, taken: (name: string) => boolean) {
  const extension = type.split("/")[1]?.replace("jpeg", "jpg").replace(/\W.*$/, "") || "png";
  for (;;) {
    const id = Array.from(
      crypto.getRandomValues(new Uint8Array(6)),
      (byte) => NAME_ALPHABET[byte % NAME_ALPHABET.length],
    ).join("");
    const name = `${date}-${id}.${extension}`;
    if (!taken(name)) return name;
  }
}

// Holds the image for the next Save and returns the Markdown that embeds it.
export function attachImage(file: Blob, date: string, note: string): string {
  const name = newImageName(
    date,
    file.type,
    (candidate) => pasted.has(candidate) || note.includes(`[[${candidate}`),
  );
  pasted.set(name, file);
  waiting.add(name);
  return `![[${name}]]`;
}

// Uploads the waiting images that `contents` embeds, and throws when one fails.
// Images deleted from the note before saving are never uploaded.
export async function uploadImages(contents: string): Promise<void> {
  const names = [...waiting].filter((name) => contents.includes(`[[${name}`));
  const results = await Promise.allSettled(names.map(upload));
  const failures = names.filter((_, index) => results[index]?.status === "rejected");
  if (failures.length) {
    throw new Error(`Could not save ${failures.join(", ")}. Save again to retry.`);
  }
}

// What an <img> shows for ![[name]]: the pasted file while it is in this
// page, or else the saved image.
export function imageSource(name: string): string {
  const blob = pasted.get(name);
  return blob ? URL.createObjectURL(blob) : loggerImageURL(name);
}

// The bytes go straight to a presigned S3 URL, because API Gateway and Lambda
// cap requests at 6 MB; the server then moves them into Drive.
async function upload(name: string) {
  const blob = pasted.get(name)!;
  const path = loggerImageURL(name);
  const request: LoggerImageUploadRequest = { type: blob.type, size: blob.size };
  const { url } = await requestJSON<LoggerImageUpload>(
    `${path}/upload-url`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    },
    "Could not start the image upload",
  );
  const response = await fetch(url, {
    method: "PUT",
    headers: { "content-type": blob.type },
    body: blob,
  });
  if (!response.ok) throw new Error(`Image upload failed (HTTP ${response.status}).`);
  await requestJSON(path, { method: "POST" }, "Could not save the image");
  waiting.delete(name);
}
