// @vitest-environment jsdom

import { EditorView } from "@codemirror/view";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Logger } from "./Logger";

const note = { title: "2026-12-22.md", contents: "### 2026-12-22\n" };

beforeAll(() => {
  // jsdom lays nothing out; the editor only needs these to exist.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.assign(Range.prototype, {
    getClientRects: () => [],
    getBoundingClientRect: () => new DOMRect(),
  });
  Object.assign(URL, { createObjectURL: () => "blob:pasted", revokeObjectURL: () => {} });
});

beforeEach(() => localStorage.clear());

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderLogger(email: string | null = "admin@example.com") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(["admin", "session"], {
    session: email ? { email, name: null, picture: null } : null,
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <Logger />
    </QueryClientProvider>,
  );
}

// Answers the logger's requests the way the server does, and records them.
function mockServer(contents = note.contents) {
  const requests: { url: string; method: string; body: unknown }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : (init?.body ?? null);
    requests.push({ url, method, body });
    if (url === "/api/admin/logger" && method === "GET")
      return Response.json({ ...note, contents });
    if (url === "/api/admin/logger") return Response.json(body);
    if (url.endsWith("/upload-url")) return Response.json({ url: "https://s3.test/upload" });
    if (url === "https://s3.test/upload") return new Response(null, { status: 200 });
    if (url.startsWith("/api/admin/logger/images/")) return Response.json({ name: "saved" });
    return new Response(null, { status: 404 });
  });
  return requests;
}

async function openEditor() {
  const content = await waitFor(() => {
    const element = document.querySelector<HTMLElement>(".cm-content");
    if (!element) throw new Error("no editor yet");
    return element;
  });
  return EditorView.findFromDOM(content)!;
}

describe("Logger", () => {
  it("sends a visitor without an admin session to /admin without loading the note", () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");

    renderLogger(null);

    expect(screen.getByRole("link", { name: "Sign in as admin" }).getAttribute("href")).toBe(
      "/admin",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("saves edits to Drive once typing pauses, keeping a draft until then", async () => {
    const requests = mockServer();
    renderLogger();
    const view = await openEditor();
    expect(view.state.doc.toString()).toBe(note.contents);

    view.dispatch({ changes: { from: view.state.doc.length, insert: "Hello" } });
    view.dispatch({ changes: { from: view.state.doc.length, insert: " world" } });
    expect(JSON.parse(localStorage.getItem("logger:draft")!)).toEqual({
      title: note.title,
      contents: `${note.contents}Hello world`,
    });

    await waitFor(() => expect(localStorage.getItem("logger:draft")).toBeNull(), {
      timeout: 3000,
    });
    const saves = requests.filter((request) => request.method === "POST");
    expect(saves).toEqual([
      {
        url: "/api/admin/logger",
        method: "POST",
        body: { title: note.title, contents: `${note.contents}Hello world` },
      },
    ]);
  });

  it("reopens an unsaved draft of today's note and saves it", async () => {
    localStorage.setItem(
      "logger:draft",
      JSON.stringify({ title: note.title, contents: `${note.contents}unsaved` }),
    );
    const requests = mockServer();
    renderLogger();
    const view = await openEditor();

    expect(view.state.doc.toString()).toBe(`${note.contents}unsaved`);
    await waitFor(() =>
      expect(requests).toContainEqual({
        url: "/api/admin/logger",
        method: "POST",
        body: { title: note.title, contents: `${note.contents}unsaved` },
      }),
    );
  });

  it("embeds pasted images the way Obsidian does and uploads each to Drive", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 22, 9, 30, 15) });
    const requests = mockServer();
    renderLogger();
    const view = await openEditor();
    view.dispatch({ selection: { anchor: view.state.doc.length } });

    const first = new File(["first"], "image.png", { type: "image/png" });
    const second = new File(["second!"], "image.png", { type: "image/png" });
    const third = new File(["third"], "photo.jpeg", { type: "image/jpeg" });
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", {
      value: {
        items: [first, second, third].map((file) => ({
          kind: "file",
          type: file.type,
          getAsFile: () => file,
        })),
        getData: () => "",
      },
    });
    view.contentDOM.dispatchEvent(paste);
    vi.useRealTimers();

    expect(view.state.doc.toString()).toBe(
      `${note.contents}\n![[Pasted image 20261222093015.png]]\n\n![[Pasted image 20261222093015 1.png]]\n\n![[Pasted image 20261222093015.jpg]]\n\n`,
    );
    const firstPath = "/api/admin/logger/images/Pasted%20image%2020261222093015.png";
    await waitFor(() =>
      expect(requests.filter((request) => request.url.startsWith(firstPath))).toEqual([
        {
          url: `${firstPath}/upload-url`,
          method: "POST",
          body: { type: "image/png", size: 5 },
        },
        { url: firstPath, method: "POST", body: null },
      ]),
    );
    await waitFor(() =>
      expect(
        new Set(requests.filter((request) => request.method === "PUT").map((put) => put.body)),
      ).toEqual(new Set([first, second, third])),
    );
  });

  it("shows ![[name]] images from the server, but not inside code or for notes", async () => {
    mockServer(
      [
        "![[CleanShot 2026-12-19 at 18.09.16.png]]",
        "![[four-seasons.png|300]] and text",
        "`![[in code.png]]`",
        "```",
        "![[in a fence.png]]",
        "```",
        "![[Some note]]",
      ].join("\n"),
    );
    renderLogger();
    await openEditor();

    await waitFor(() =>
      expect(
        Array.from(document.querySelectorAll(".cm-embed img"), (image) =>
          image.getAttribute("src"),
        ),
      ).toEqual([
        "/api/admin/logger/images/CleanShot%202026-12-19%20at%2018.09.16.png",
        "/api/admin/logger/images/four-seasons.png",
      ]),
    );
  });
});
