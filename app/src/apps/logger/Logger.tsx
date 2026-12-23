import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { adminSessionQueryOptions } from "#/core/auth/adminSession";
import { requestJSON } from "#/core/http";
import type { LoggerNote } from "./contract";
import { createLoggerEditor } from "./editor";
import { uploadImages } from "./images";

type SaveState = "idle" | "saving" | "saved" | "error";

export function Logger() {
  const sessionQuery = useQuery(adminSessionQueryOptions());
  const session = sessionQuery.data?.session ?? null;
  const noteQuery = useQuery({
    queryKey: ["admin", "logger"],
    queryFn: getNote,
    enabled: session !== null,
    retry: false,
    // The editor keeps the note it opened with, and refetching would replace it.
    // Each open loads the note again, so it never shows a copy from before a save.
    staleTime: Infinity,
    gcTime: 0,
  });

  const error = sessionQuery.error ?? noteQuery.error;
  if (error) {
    return (
      <LoggerMessage>
        Could not open the logger. {error instanceof Error ? error.message : ""}
      </LoggerMessage>
    );
  }
  if (sessionQuery.isPending) return <LoggerMessage />;
  if (!session) {
    return (
      <LoggerMessage>
        The logger edits a private note. <a href="/admin">Sign in as admin</a>, then come back.
      </LoggerMessage>
    );
  }
  if (!noteQuery.data) return <LoggerMessage />;
  return <LoggerEditor initialNote={noteQuery.data} />;
}

function LoggerEditor({ initialNote }: { initialNote: LoggerNote }) {
  const parent = useRef<HTMLElement>(null);
  const resetTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [title, setTitle] = useState(initialNote.title);
  const [contents, setContents] = useState(initialNote.contents);
  const [savedContents, setSavedContents] = useState(initialNote.contents);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(
    () =>
      parent.current
        ? createLoggerEditor(
            parent.current,
            initialNote.title.replace(/\.md$/, ""),
            initialNote.contents,
            setContents,
          )
        : undefined,
    [initialNote],
  );
  useEffect(() => () => clearTimeout(resetTimer.current), []);

  const save = useMutation({
    // Images first, so the saved note never embeds an image Drive doesn't have.
    mutationFn: async (note: LoggerNote) => {
      await uploadImages(note.contents);
      return saveNote(note);
    },
    onMutate: () => {
      clearTimeout(resetTimer.current);
      setSaveState("saving");
      setSaveError(null);
    },
    onSuccess: (note) => {
      setTitle(note.title);
      setSavedContents(note.contents);
      setSaveState("saved");
      resetTimer.current = setTimeout(() => setSaveState("idle"), 1800);
    },
    onError: (error) => {
      setSaveState("error");
      setSaveError(error instanceof Error ? error.message : "Could not save the logger.");
    },
  });

  const isDirty = contents !== savedContents;

  return (
    <div className="logger">
      <header className="logger-toolbar">
        <h1 className="logger-title">{title}</h1>
        <div className="logger-actions">
          {saveError ? <p className="logger-save-message">{saveError}</p> : null}
          <button
            className={`logger-save-button is-${saveState}`}
            disabled={!isDirty || saveState === "saving"}
            onClick={() => save.mutate({ title, contents })}
            type="button"
          >
            {saveState === "saving" ? "Saving..." : saveState === "saved" ? "Saved" : "Save"}
          </button>
        </div>
      </header>
      <main className="logger-editor" ref={parent} />
    </div>
  );
}

function LoggerMessage({ children }: { children?: React.ReactNode }) {
  return (
    <main className="logger">
      <p className="logger-message">{children}</p>
    </main>
  );
}

function getNote(): Promise<LoggerNote> {
  return requestJSON<LoggerNote>("/api/admin/logger", undefined, "Could not load the logger");
}

function saveNote(note: LoggerNote): Promise<LoggerNote> {
  return requestJSON<LoggerNote>(
    "/api/admin/logger",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(note),
    },
    "Could not save the logger",
  );
}
