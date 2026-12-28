// @vitest-environment jsdom

import { EditorView } from "@codemirror/view";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderLogger(email: string | null = "admin@example.com") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(["admin", "session"], {
    session: email ? { email, name: null, picture: null } : null,
  });
  const app = (open: boolean) => (
    <QueryClientProvider client={queryClient}>{open ? <Logger /> : null}</QueryClientProvider>
  );
  const result = render(app(true));
  // Leaves the logger and comes back within the app, as Back and Forward do.
  const reopen = async () => {
    result.rerender(app(false));
    await new Promise((resolve) => setTimeout(resolve, 10));
    result.rerender(app(true));
  };
  return { ...result, reopen };
}

// Answers the logger's requests the way the server does, and records them.
function mockServer(contents = note.contents, uploadFailures = 0, linkTitle?: Promise<string>) {
  const requests: { url: string; method: string; body: unknown }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : (init?.body ?? null);
    requests.push({ url, method, body });
    if (url === "/api/admin/logger" && method === "GET")
      return Response.json({ ...note, contents });
    if (url === "/api/admin/logger") {
      contents = (body as { contents: string }).contents;
      return Response.json(body);
    }
    if (url.endsWith("/upload-url") && uploadFailures-- > 0)
      return Response.json({ message: "Lambda timed out." }, { status: 504 });
    if (url.endsWith("/upload-url")) return Response.json({ url: "https://s3.test/upload" });
    if (url === "https://s3.test/upload") return new Response(null, { status: 200 });
    if (url.startsWith("/api/admin/logger/images/")) return Response.json({ name: "saved" });
    if (url === "/api/admin/logger/link-preview" && linkTitle)
      return Response.json({ title: await linkTitle });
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

async function clickSave() {
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Save" })).toHaveProperty("disabled", false),
  );
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
}

function pasteText(view: EditorView, text: string) {
  const paste = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", {
    value: { items: [], getData: (type: string) => (type === "text/plain" ? text : "") },
  });
  view.contentDOM.dispatchEvent(paste);
}

function pasteFiles(view: EditorView, files: File[]) {
  const paste = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", {
    value: {
      items: files.map((file) => ({ kind: "file", type: file.type, getAsFile: () => file })),
      getData: () => "",
    },
  });
  view.contentDOM.dispatchEvent(paste);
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

  it("saves edits only when Save is clicked", async () => {
    const requests = mockServer();
    renderLogger();
    const view = await openEditor();
    const save = screen.getByRole("button", { name: "Save" });
    expect(screen.getByRole("heading", { name: note.title })).toBeTruthy();
    expect(save).toHaveProperty("disabled", true);

    view.dispatch({ changes: { from: view.state.doc.length, insert: "Hello" } });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(requests.filter((request) => request.method === "POST")).toEqual([]);
    expect(save).toHaveProperty("disabled", false);

    fireEvent.click(save);
    await waitFor(() => expect(screen.getByRole("button", { name: "Saved" })).toBeTruthy());
    expect(requests.filter((request) => request.method === "POST")).toEqual([
      {
        url: "/api/admin/logger",
        method: "POST",
        body: { title: note.title, contents: `${note.contents}Hello` },
      },
    ]);
    expect(screen.getByRole("button", { name: "Saved" })).toHaveProperty("disabled", true);
  });

  it("shows why a save failed in the save bar", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) =>
      init?.method
        ? Response.json({ message: "Drive is unavailable." }, { status: 503 })
        : Response.json(note),
    );
    renderLogger();
    const view = await openEditor();

    view.dispatch({ changes: { from: view.state.doc.length, insert: "Hello" } });
    await clickSave();
    await waitFor(() => expect(screen.getByText("Drive is unavailable.")).toBeTruthy());
    expect(screen.getByRole("button", { name: "Save" }).className).toContain("is-error");
  });

  it("opens the saved note after leaving the logger and coming back", async () => {
    mockServer();
    const { reopen } = renderLogger();
    let view = await openEditor();
    view.dispatch({ changes: { from: view.state.doc.length, insert: "B" } });
    await clickSave();
    await waitFor(() => expect(screen.getByRole("button", { name: "Saved" })).toBeTruthy());

    await reopen();
    view = await openEditor();
    expect(view.state.doc.toString()).toBe(`${note.contents}B`);
  });

  it("names pasted images by the note's date and uploads them on Save, before the note", async () => {
    const requests = mockServer();
    renderLogger();
    const view = await openEditor();
    view.dispatch({ selection: { anchor: view.state.doc.length } });

    const first = new File(["first"], "image.png", { type: "image/png" });
    const second = new File(["second!"], "image.png", { type: "image/png" });
    const deleted = new File(["third"], "photo.jpeg", { type: "image/jpeg" });
    pasteFiles(view, [first, second, deleted]);

    const names = [...view.state.doc.toString().matchAll(/!\[\[([^\]]+)\]\]/g)].map((m) => m[1]);
    expect(names).toEqual([
      expect.stringMatching(/^2026-12-22-[a-z0-9]{6}\.png$/),
      expect.stringMatching(/^2026-12-22-[a-z0-9]{6}\.png$/),
      expect.stringMatching(/^2026-12-22-[a-z0-9]{6}\.jpg$/),
    ]);
    expect(new Set(names).size).toBe(3);
    expect(requests).toHaveLength(1);

    const line = view.state.doc.line(view.state.doc.lines - 2);
    expect(line.text).toBe(`![[${names[2]}]]`);
    view.dispatch({ changes: { from: line.from, to: line.to + 1 } });
    await clickSave();
    await waitFor(() => expect(screen.getByRole("button", { name: "Saved" })).toBeTruthy());

    const firstPath = `/api/admin/logger/images/${names[0]}`;
    expect(requests.filter((request) => request.url.startsWith(firstPath))).toEqual([
      { url: `${firstPath}/upload-url`, method: "POST", body: { type: "image/png", size: 5 } },
      { url: firstPath, method: "POST", body: null },
    ]);
    expect(requests.filter((request) => request.method === "PUT").map((put) => put.body)).toEqual(
      expect.arrayContaining([first, second]),
    );
    expect(requests.some((request) => request.url.includes(names[2]!))).toBe(false);
    expect(requests.at(-1)).toEqual({
      url: "/api/admin/logger",
      method: "POST",
      body: { title: note.title, contents: view.state.doc.toString() },
    });
  });

  it("attaches images picked with the paperclip after the cursor's line, never inside it", async () => {
    mockServer("First line here.\nSecond line.\n");
    renderLogger();
    const view = await openEditor();
    view.dispatch({ selection: { anchor: "First".length } });

    fireEvent.click(screen.getByRole("button", { name: "Attach image" }));
    const input = document.querySelector<HTMLInputElement>(".logger-attach-input")!;
    const image = new File(["gif"], "loop.webp", { type: "image/webp" });
    const notes = new File(["text"], "notes.txt", { type: "text/plain" });
    Object.defineProperty(input, "files", { value: [notes, image], configurable: true });
    fireEvent.change(input);

    const name = /!\[\[([^\]]+)\]\]/.exec(view.state.doc.toString())?.[1];
    expect(name).toMatch(/^2026-12-22-[a-z0-9]{6}\.webp$/);
    expect(view.state.doc.toString()).toBe(`First line here.\n\n![[${name}]]\n\nSecond line.\n`);
  });

  it("keeps the note unsaved when an image fails to upload", async () => {
    const requests = mockServer(note.contents, 1);
    renderLogger();
    const view = await openEditor();
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    pasteFiles(view, [new File(["x"], "image.png", { type: "image/png" })]);
    const name = /!\[\[([^\]]+)\]\]/.exec(view.state.doc.toString())?.[1];

    await clickSave();
    await waitFor(() =>
      expect(screen.getByText(`Could not save ${name}. Save again to retry.`)).toBeTruthy(),
    );
    expect(
      requests.some((request) => request.url === "/api/admin/logger" && request.method === "POST"),
    ).toBe(false);

    await clickSave();
    await waitFor(() => expect(screen.getByRole("button", { name: "Saved" })).toBeTruthy());
    expect(requests.filter((request) => request.url.endsWith("/upload-url"))).toHaveLength(2);
  });

  it("shows ... while a pasted link's title loads, without saving it", async () => {
    let sendTitle = (_title: string) => {};
    const requests = mockServer("", 0, new Promise((resolve) => (sendTitle = resolve)));
    renderLogger();
    const view = await openEditor();
    pasteText(view, "https://example.com/a");
    view.dispatch(view.state.replaceSelection(" "));
    pasteText(view, "https://example.com/a");

    expect(view.state.doc.toString()).toBe("[](https://example.com/a) [](https://example.com/a)");
    expect(view.contentDOM.textContent).toBe(
      "[...](https://example.com/a) [...](https://example.com/a)",
    );
    await clickSave();
    await waitFor(() => expect(screen.getByRole("button", { name: "Saved" })).toBeTruthy());
    expect(requests.at(-1)?.body).toEqual({
      title: note.title,
      contents: "[](https://example.com/a) [](https://example.com/a)",
    });

    view.dispatch({ changes: { from: 0, insert: "See " } });
    sendTitle(" Example [A] ");
    await waitFor(() =>
      expect(view.state.doc.toString()).toBe(
        "See [Example \\[A\\]](https://example.com/a) [Example \\[A\\]](https://example.com/a)",
      ),
    );
    expect(document.querySelector(".cm-link-loading")).toBeNull();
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
