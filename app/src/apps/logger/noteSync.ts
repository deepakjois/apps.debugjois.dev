// Saves the note to Google Drive a moment after typing stops, and when the tab
// is hidden. Until Drive has the latest text, a draft in local storage keeps
// it, so a reload or a lost connection doesn't lose it.
import { requestJSON } from "#/core/http";
import type { LoggerNote } from "./contract";
import { reportSaved } from "./status";

const DRAFT_KEY = "logger:draft";
const SAVE_DELAY_MS = 1000;
// Browsers cap the bodies of keepalive requests, which outlive the page, at 64 KiB.
const KEEPALIVE_LIMIT = 60_000;

export function getNote(): Promise<LoggerNote> {
  return requestJSON<LoggerNote>("/api/admin/logger", undefined, "Could not load the logger");
}

function saveNote(note: LoggerNote): Promise<LoggerNote> {
  const body = JSON.stringify(note);
  return requestJSON<LoggerNote>(
    "/api/admin/logger",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      keepalive: body.length < KEEPALIVE_LIMIT,
    },
    "Could not save the logger",
  );
}

// The draft left by an earlier visit when it is for the same day's note, or
// else the note.
export function withDraft(note: LoggerNote): string {
  try {
    const draft = JSON.parse(localStorage.getItem(DRAFT_KEY) ?? "null") as LoggerNote | null;
    if (draft?.title === note.title && typeof draft.contents === "string") return draft.contents;
  } catch {
    // No storage, or no readable draft.
  }
  return note.contents;
}

function writeDraft(draft: LoggerNote | null) {
  try {
    if (draft) localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    else localStorage.removeItem(DRAFT_KEY);
  } catch {
    // Without storage, only the save to Drive keeps the text.
  }
}

type NoteSyncOptions = {
  /** The text the editor starts with, which may be a draft newer than `note`. */
  contents: string;
  /** Replaces the editor's text with a newer note from Drive. */
  replace: (contents: string) => void;
  onSaved: () => void;
};

export function createNoteSync(note: LoggerNote, { contents, replace, onSaved }: NoteSyncOptions) {
  let title = note.title;
  let saved = note.contents;
  let latest = contents;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // One save at a time, in order.
  let queue = Promise.resolve();

  const unsaved = () => latest !== saved || timer !== undefined;

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    queue = queue.then(saveLatest);
    return queue;
  }

  async function saveLatest() {
    if (latest === saved) return;
    const contents = latest;
    try {
      await saveNote({ title, contents });
      saved = contents;
      if (latest === saved) writeDraft(null);
      reportSaved("note", true);
      onSaved();
    } catch {
      reportSaved("note", false);
    }
  }

  // Picks up edits made elsewhere, such as in Obsidian or after midnight, while
  // the tab was in the background.
  async function refresh() {
    const note = await getNote().catch(() => null);
    if (!note || unsaved()) return;
    title = note.title;
    if (note.contents !== latest) {
      saved = latest = note.contents;
      replace(note.contents);
    }
  }

  function onVisibilityChange() {
    if (document.visibilityState === "hidden") void flush();
    else if (!unsaved()) void refresh();
  }

  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pagehide", flush);
  window.addEventListener("online", flush);
  if (latest !== saved) void flush();

  return {
    changed(contents: string) {
      if (contents === latest) return;
      latest = contents;
      writeDraft(latest === saved ? null : { title, contents });
      clearTimeout(timer);
      timer = setTimeout(() => void flush(), SAVE_DELAY_MS);
    },
    destroy() {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("online", flush);
      void flush();
    },
  };
}
