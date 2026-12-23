// Pasted images go to the attachments folder beside the daily notes in Google
// Drive, and the note embeds each as ![[name]], as Obsidian does. Until an
// image is saved there, it waits in IndexedDB, so neither a reload nor a lost
// connection loses it, and the editor shows the pasted file itself.
import { requestJSON } from "#/core/http";
import { loggerImageURL, type LoggerImageUpload, type LoggerImageUploadRequest } from "./contract";

const STORE = "waiting-images";
const pasted = new Map<string, Blob>();
const uploading = new Set<string>();
const failed = new Set<string>();
const failureListeners = new Set<(count: number) => void>();
let database: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("logger", 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB did not open"));
  }).catch((error: unknown) => {
    database = undefined;
    throw error;
  });
  return database;
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDatabase();
  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction(STORE, mode);
    const request = run(transaction.objectStore(STORE));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onerror = transaction.onabort = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction failed"));
  });
}

// Calls `listener` with the number of images that failed to save, after each
// attempt, and returns a function that stops.
export function onImageFailures(listener: (count: number) => void): () => void {
  failureListeners.add(listener);
  return () => failureListeners.delete(listener);
}

// Obsidian's name for a pasted image, such as "Pasted image 20261222093015.png",
// with " 1", " 2" and so on added when `taken` already has it.
export function pastedImageName(
  type: string,
  taken: (name: string) => boolean,
  now = new Date(),
): string {
  const extension = type.split("/")[1]?.replace("jpeg", "jpg").replace(/\W.*$/, "") || "png";
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp =
    String(now.getFullYear()) +
    [now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds()]
      .map(pad)
      .join("");
  for (let copy = 0; ; copy++) {
    const name = `Pasted image ${stamp}${copy ? ` ${copy}` : ""}.${extension}`;
    if (!taken(name)) return name;
  }
}

// Starts saving the image and returns the Markdown that embeds it.
export function attachImage(file: Blob, note: string): string {
  const name = pastedImageName(
    file.type,
    (candidate) => pasted.has(candidate) || note.includes(`[[${candidate}`),
  );
  pasted.set(name, file);
  void withStore("readwrite", (store) => store.put(file, name))
    .catch(() => undefined)
    .then(() => upload(name, file));
  return `![[${name}]]`;
}

// Retries the images that an earlier visit or a failed attempt left waiting.
export async function uploadWaitingImages() {
  const names = await withStore("readonly", (store) => store.getAllKeys()).catch(() => []);
  for (const name of names) {
    if (typeof name !== "string" || uploading.has(name)) continue;
    const blob = pasted.get(name) ?? (await waitingImage(name));
    if (blob) void upload(name, blob);
  }
}

// What an <img> shows for ![[name]]: the pasted file while it is in this
// browser, or else the saved image.
export async function imageSource(name: string): Promise<string> {
  const blob = pasted.get(name) ?? (await waitingImage(name));
  return blob ? URL.createObjectURL(blob) : loggerImageURL(name);
}

async function waitingImage(name: string): Promise<Blob | undefined> {
  const blob = await withStore<unknown>("readonly", (store) => store.get(name)).catch(
    () => undefined,
  );
  if (!(blob instanceof Blob)) return undefined;
  pasted.set(name, blob);
  return blob;
}

// The bytes go straight to a presigned S3 URL, because API Gateway and Lambda
// cap requests at 6 MB; the server then moves them into Drive.
async function upload(name: string, blob: Blob) {
  if (uploading.has(name)) return;
  uploading.add(name);
  try {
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
    failed.delete(name);
    await withStore("readwrite", (store) => store.delete(name)).catch(() => undefined);
  } catch {
    failed.add(name);
  } finally {
    uploading.delete(name);
    for (const listener of failureListeners) listener(failed.size);
  }
}
