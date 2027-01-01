// Shows ![[name]] as the image it names, and ![](url) as the YouTube video, X
// post or Instagram post it links. On a line of its own, the embed replaces the line until the
// cursor moves onto it, as in Obsidian; then the Markdown shows above the
// embed.
import { syntaxTree } from "@codemirror/language";
import { Prec, StateField, type EditorState, type Range } from "@codemirror/state";
import { Decoration, EditorView, keymap, WidgetType, type DecorationSet } from "@codemirror/view";
import { imageSource } from "./images";
import { embedTarget, parseHttpUrl, type EmbedTarget } from "./pasteRules";

type Target = EmbedTarget | { kind: "image"; name: string };

type XWidgets = {
  ready: (callback: (twttr: XWidgets) => void) => void;
  widgets: {
    createTweet: (id: string, box: HTMLElement, options: object) => Promise<HTMLElement | null>;
  };
};

declare global {
  interface Window {
    twttr?: XWidgets;
  }
}

// Obsidian's embed, with an optional |size or #heading after the name.
const WIKI_EMBED = /!\[\[([^\]|#^\n]+)(?:[|#^][^\]\n]*)?\]\]/g;
const IMAGE_FILE = /\.(?:avif|bmp|gif|jpe?g|png|svg|webp)$/i;
const CODE = new Set(["FencedCode", "CodeBlock", "InlineCode", "HTMLBlock", "CommentBlock"]);

let xWidgets: Promise<XWidgets> | undefined;

function loadXWidgets(): Promise<XWidgets> {
  xWidgets ??= new Promise<XWidgets>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://platform.x.com/widgets.js";
    script.async = true;
    script.onload = () => window.twttr?.ready(resolve);
    script.onerror = () => {
      xWidgets = undefined;
      reject(new Error("X widgets did not load"));
    };
    document.head.append(script);
  });
  return xWidgets;
}

function loaded(image: HTMLImageElement): Promise<void> {
  return new Promise((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error("image did not load"));
  });
}

// Instagram's frame posts its height as {"type":"MEASURE","details":{"height":…}}.
// Reading it sizes the frame without running Instagram's embed.js here.
function instagramHeight(data: unknown): number | null {
  try {
    const message: unknown = typeof data === "string" ? JSON.parse(data) : null;
    if (typeof message !== "object" || message === null) return null;
    const { type, details } = message as { type?: unknown; details?: { height?: unknown } };
    const height = details?.height;
    return type === "MEASURE" && Number.isInteger(height) && Number(height) > 0
      ? Math.min(Number(height), 10000)
      : null;
  } catch {
    return null;
  }
}

const missing: Record<Target["kind"], string> = {
  image: "Image not found",
  youtube: "Couldn't load this video",
  x: "Couldn't load this post",
  instagram: "Couldn't load this post",
};

// Fills `box` with the embed, or throws to show `missing` instead. `signal`
// aborts when the embed leaves the editor.
async function render(target: Target, box: HTMLElement, signal: AbortSignal): Promise<void> {
  switch (target.kind) {
    case "image": {
      const image = box.appendChild(document.createElement("img"));
      image.alt = "";
      const load = loaded(image);
      image.src = imageSource(target.name);
      return load;
    }
    case "youtube": {
      // The attributes of YouTube's own embed code.
      const frame = box.appendChild(document.createElement("iframe"));
      frame.src = `https://www.youtube.com/embed/${target.id}${target.start ? `?start=${target.start}` : ""}`;
      frame.title = "YouTube video player";
      frame.allow =
        "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share";
      frame.referrerPolicy = "strict-origin-when-cross-origin";
      frame.allowFullscreen = true;
      if (target.vertical) frame.className = "is-vertical";
      return;
    }
    case "x": {
      const twttr = await loadXWidgets();
      const post = await twttr.widgets.createTweet(target.id, box, { theme: "dark", dnt: true });
      if (!post) throw new Error("missing");
      return;
    }
    case "instagram": {
      // The link stays until the frame reports its height, so a blocked frame
      // still leaves a way to the post.
      const link = box.appendChild(document.createElement("a"));
      link.href = target.permalink;
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = "View post on Instagram";
      const frame = box.appendChild(document.createElement("iframe"));
      frame.title = "Instagram post";
      frame.height = "0";
      frame.allowFullscreen = true;
      frame.referrerPolicy = "no-referrer";
      frame.src = `${target.permalink}embed/captioned/?cr=1&v=14`;
      window.addEventListener(
        "message",
        (event) => {
          if (event.origin !== "https://www.instagram.com") return;
          if (event.source !== frame.contentWindow) return;
          const height = instagramHeight(event.data);
          if (!height) return;
          frame.height = String(height);
          link.remove();
        },
        { signal },
      );
    }
  }
}

type EmbedElement = HTMLDivElement & { observer?: ResizeObserver; removed?: AbortController };

class EmbedWidget extends WidgetType {
  constructor(
    readonly target: Target,
    readonly source: string,
  ) {
    super();
  }

  // The same source keeps its DOM, so a playing video survives edits elsewhere.
  override eq(other: EmbedWidget) {
    return other.source === this.source;
  }

  toDOM(view: EditorView) {
    const outer: EmbedElement = document.createElement("div");
    outer.className = `cm-embed is-${this.target.kind}`;
    const box = outer.appendChild(document.createElement("div"));
    // Rounds the embed up to whole rows, so the text below stays on the grid.
    outer.observer = new ResizeObserver(() => {
      const row = parseFloat(getComputedStyle(outer).lineHeight);
      outer.style.height = `${Math.ceil(box.offsetHeight / row) * row}px`;
      view.requestMeasure();
    });
    outer.observer.observe(box);
    outer.removed = new AbortController();
    render(this.target, box, outer.removed.signal).catch(() => {
      box.replaceChildren(missing[this.target.kind]);
      box.className = "cm-embed-missing";
    });
    return outer;
  }

  override destroy(outer: EmbedElement) {
    outer.observer?.disconnect();
    outer.removed?.abort();
    const image = outer.querySelector("img");
    if (image?.src.startsWith("blob:")) URL.revokeObjectURL(image.src);
  }

  // Clicking the embed puts the cursor on its line, which shows the Markdown.
  override ignoreEvent() {
    return false;
  }
}

function inCode(state: EditorState, pos: number): boolean {
  let node = syntaxTree(state).resolveInner(pos, 1);
  for (;;) {
    if (CODE.has(node.name)) return true;
    if (!node.parent) return false;
    node = node.parent;
  }
}

// Every embed in the note, with where its Markdown starts and ends.
function findEmbeds(
  state: EditorState,
): { from: number; to: number; target: Target; source: string }[] {
  const embeds: { from: number; to: number; target: Target; source: string }[] = [];
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== "Image") return;
      const urlNode = node.node.getChild("URL");
      const url = urlNode && state.sliceDoc(urlNode.from, urlNode.to).replace(/^<(.*)>$/, "$1");
      const parsed = url ? parseHttpUrl(url) : null;
      const target = parsed && embedTarget(parsed);
      if (url && target) embeds.push({ from: node.from, to: node.to, target, source: url });
      return false;
    },
  });
  const text = state.doc.toString();
  for (const match of text.matchAll(WIKI_EMBED)) {
    const name = match[1]?.trim() ?? "";
    if (!IMAGE_FILE.test(name) || inCode(state, match.index)) continue;
    const to = match.index + match[0].length;
    embeds.push({ from: match.index, to, target: { kind: "image", name }, source: `[[${name}]]` });
  }
  return embeds;
}

function embedDecorations(state: EditorState): DecorationSet {
  const decorations: Range<Decoration>[] = [];
  for (const { from, to, target, source } of findEmbeds(state)) {
    const widget = new EmbedWidget(target, source);
    const line = state.doc.lineAt(from);
    const alone = to <= line.to && line.text.trim() === state.sliceDoc(from, to);
    const editing = state.selection.ranges.some((r) => r.from <= line.to && r.to >= line.from);
    const end = state.doc.lineAt(to).to;
    // Below the line, the widget starts the next line rather than ending this
    // one: CodeMirror drops a line break after each keystroke typed in front
    // of a block widget at the end of a line.
    const below =
      end < state.doc.length
        ? Decoration.widget({ widget, block: true, side: -1 }).range(end + 1)
        : Decoration.widget({ widget, block: true, side: 1 }).range(end);
    decorations.push(
      alone && !editing
        ? Decoration.replace({ widget, block: true }).range(line.from, line.to)
        : below,
    );
  }
  return Decoration.set(decorations, true);
}

// Block widgets change the layout, so they come from a state field.
const embedField = StateField.define<DecorationSet>({
  create: embedDecorations,
  update(decorations, transaction) {
    const reparsed = syntaxTree(transaction.startState) !== syntaxTree(transaction.state);
    return transaction.docChanged || transaction.selection || reparsed
      ? embedDecorations(transaction.state)
      : decorations;
  },
  provide: (field) => EditorView.decorations.from(field),
});

// Up and Down would jump over a line the embed hides; stop on it instead, so
// its Markdown shows.
function moveOntoEmbed(view: EditorView, forward: boolean): boolean {
  const { state } = view;
  const range = state.selection.main;
  const line = state.doc.lineAt(range.head);
  const number = line.number + (forward ? 1 : -1);
  if (!range.empty || number < 1 || number > state.doc.lines) return false;
  // Still inside a wrapped line: move as usual.
  const moved = view.moveVertically(range, forward);
  if (moved.head !== range.head && state.doc.lineAt(moved.head).number === line.number)
    return false;

  const next = state.doc.line(number);
  let hidden = false;
  state.field(embedField).between(next.from, next.to, (from, to) => {
    if (from === next.from && to === next.to) hidden = true;
  });
  if (!hidden) return false;
  view.dispatch({ selection: { anchor: next.from }, scrollIntoView: true });
  return true;
}

export const embeds = [
  embedField,
  Prec.high(
    keymap.of([
      { key: "ArrowDown", run: (view) => moveOntoEmbed(view, true) },
      { key: "ArrowUp", run: (view) => moveOntoEmbed(view, false) },
    ]),
  ),
];
