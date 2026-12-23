import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { adminSessionQueryOptions } from "#/core/auth/adminSession";
import type { LoggerNote } from "./contract";
import { createLoggerEditor } from "./editor";
import { getNote } from "./noteSync";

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
  return <LoggerEditor note={noteQuery.data} />;
}

function LoggerEditor({ note }: { note: LoggerNote }) {
  const parent = useRef<HTMLElement>(null);
  useEffect(() => (parent.current ? createLoggerEditor(parent.current, note) : undefined), [note]);
  return <main className="logger" ref={parent} />;
}

function LoggerMessage({ children }: { children?: React.ReactNode }) {
  return (
    <main className="logger">
      <p className="logger-message">{children}</p>
    </main>
  );
}
