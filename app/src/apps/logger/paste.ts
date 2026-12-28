import { syntaxTree } from "@codemirror/language";
import { StateEffect, StateField, type EditorState } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { requestJSON } from "#/core/http";
import type { LoggerLinkPreview } from "./contract";
import { embeds } from "./embeds";
import { attachImage } from "./images";
import { asBlock, markdownLink, planPaste } from "./pasteRules";

// Inside these, a paste stays exactly as copied. Code blocks and HTML blocks
// count up to their end, since an unclosed fence runs to the end of the note.
const RAW_BLOCKS = new Set(["FencedCode", "CodeBlock", "HTMLBlock", "CommentBlock"]);
const RAW_INLINE = new Set(["InlineCode", "HTMLTag", "Comment", "URL", "Autolink", "LinkTitle"]);

function inRawText(state: EditorState, pos: number): boolean {
  // Typing `[label](` and pasting a URL should just paste the URL.
  if (state.sliceDoc(pos - 2, pos) === "](") return true;
  let node = syntaxTree(state).resolveInner(pos, -1);
  for (;;) {
    if (RAW_BLOCKS.has(node.name) && node.from < pos && pos <= node.to) return true;
    if (RAW_INLINE.has(node.name) && node.from < pos && pos < node.to) return true;
    if (!node.parent) return false;
    node = node.parent;
  }
}

// Ctrl+Shift+V (Cmd+Shift+V, or Safari's Cmd+Option+Shift+V, on a Mac) pastes
// plain text with none of the rules.
let plainPaste = false;

function handlePaste(event: ClipboardEvent, view: EditorView, date: string): boolean {
  const { state } = view;
  const { from, to } = state.selection.main;
  const data = event.clipboardData;
  if (plainPaste || !data || state.selection.ranges.length > 1 || inRawText(state, from)) {
    return false;
  }

  const images = Array.from(data.items)
    .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
    .map((item) => item.getAsFile())
    .filter((file) => file !== null);
  const plan = planPaste({
    text: data.getData("text/plain"),
    html: data.getData("text/html"),
    hasImages: images.length > 0,
    selected: state.sliceDoc(from, to),
    lineBefore: state.sliceDoc(state.doc.lineAt(from).from, from),
    lineAfter: state.sliceDoc(to, state.doc.lineAt(to).to),
  });
  if (!plan) return false;

  event.preventDefault();
  if (plan.kind === "images") {
    attachFiles(view, images, date, from, to);
    return true;
  }
  const insert =
    plan.kind === "inline"
      ? plan.text
      : asBlock(state.sliceDoc(0, from), state.sliceDoc(to), plan.text);
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + insert.length },
    scrollIntoView: true,
    userEvent: "input.paste",
  });
  if (plan.kind === "inline" && plan.titleUrl) fillLinkTitle(view, from, insert, plan.titleUrl);
  return true;
}

// Replaces `from`..`to` with a block of ![[name]] embeds, one per file, each
// name unlike any in the note or this batch.
export function attachFiles(
  view: EditorView,
  files: File[],
  date: string,
  from: number,
  to: number,
) {
  const { state } = view;
  const embeds: string[] = [];
  for (const file of files) {
    embeds.push(attachImage(file, date, state.doc.toString() + embeds.join("")));
  }
  const insert = asBlock(state.sliceDoc(0, from), state.sliceDoc(to), embeds.join("\n\n"));
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + insert.length },
    scrollIntoView: true,
    userEvent: "input.paste",
  });
}

// Shows "..." inside a pasted [](url) while its title loads. It is a widget,
// not text, so a Save in the meantime stores [](url) and no placeholder.
class LoadingTitle extends WidgetType {
  toDOM() {
    const dots = document.createElement("span");
    dots.className = "cm-link-loading";
    dots.textContent = "...";
    return dots;
  }
}

const showLoading = StateEffect.define<{ marker: Decoration; at: number }>();
const hideLoading = StateEffect.define<Decoration>();

const loadingTitles = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(markers, tr) {
    markers = markers.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(showLoading)) {
        markers = markers.update({ add: [effect.value.marker.range(effect.value.at)] });
      }
      if (effect.is(hideLoading)) {
        markers = markers.update({ filter: (_from, _to, marker) => marker !== effect.value });
      }
    }
    return markers;
  },
  provide: (field) => EditorView.decorations.from(field),
});

// Fills the empty text of the [](url) pasted at `from` with the page's title,
// unless the link was edited or removed in the meantime.
function fillLinkTitle(view: EditorView, from: number, link: string, url: string) {
  const marker = Decoration.widget({ widget: new LoadingTitle() });
  view.dispatch({ effects: showLoading.of({ marker, at: from + 1 }) });

  const finish = (title: string) => {
    let at = -1;
    for (const cursor = view.state.field(loadingTitles).iter(); cursor.value; cursor.next()) {
      if (cursor.value === marker) at = cursor.from - 1;
    }
    const intact = at >= 0 && view.state.sliceDoc(at, at + link.length) === link;
    view.dispatch({
      changes:
        title && intact
          ? { from: at, to: at + link.length, insert: markdownLink(title, url) }
          : undefined,
      effects: hideLoading.of(marker),
    });
  };
  void requestJSON<LoggerLinkPreview>(
    "/api/admin/logger/link-preview",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url }),
    },
    "Could not fetch the link title",
  ).then(
    ({ title }) => finish(title.trim()),
    () => finish(""),
  );
}

// `date` is the note's date, which names the images pasted into it.
export const pasteHandling = (date: string) => [
  EditorView.domEventHandlers({
    keydown(event) {
      plainPaste = (event.ctrlKey || event.metaKey) && event.shiftKey && event.code === "KeyV";
    },
    keyup() {
      plainPaste = false;
    },
    paste: (event, view) => handlePaste(event, view, date),
  }),
  loadingTitles,
  embeds,
];
