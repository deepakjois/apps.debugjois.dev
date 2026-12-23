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
    staleTime: Infinity,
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
  const date = initialNote.title.replace(/\.md$/, "");
  // The bar already shows the date, so the editor leaves out the note's
  // "### <date>" first line and Save puts it back.
  const match =
    new RegExp(`^### ${date}[ \\t]*(?:\\r?\\n|$)`).exec(initialNote.contents)?.[0] ?? "";
  const heading = match && !match.endsWith("\n") ? `${match}\n` : match;
  const body = initialNote.contents.slice(match.length);
  const [contents, setContents] = useState(body);
  const [savedContents, setSavedContents] = useState(body);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(
    () =>
      parent.current ? createLoggerEditor(parent.current, date, body, setContents) : undefined,
    [date, body],
  );
  useEffect(() => () => clearTimeout(resetTimer.current), []);

  const save = useMutation({
    // Images first, so the saved note never embeds an image Drive doesn't have.
    mutationFn: async (contents: string) => {
      await uploadImages(contents);
      return saveNote({ title, contents: heading + contents });
    },
    onMutate: () => {
      clearTimeout(resetTimer.current);
      setSaveState("saving");
      setSaveError(null);
    },
    onSuccess: (note, contents) => {
      setTitle(note.title);
      setSavedContents(contents);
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
            onClick={() => save.mutate(contents)}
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
