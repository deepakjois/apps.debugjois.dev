import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdownKeymap, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { RangeSetBuilder } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  keymap,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { attachments } from "./attach";
import { pasteHandling } from "./paste";

// Class names only; styles.css holds the colors.
const highlightStyle = HighlightStyle.define([
  { tag: t.heading1, class: "md-h1" },
  { tag: t.heading2, class: "md-h2" },
  { tag: t.heading3, class: "md-h3" },
  { tag: [t.heading4, t.heading5, t.heading6], class: "md-h4" },
  { tag: t.strong, class: "md-strong" },
  { tag: t.emphasis, class: "md-em" },
  { tag: t.strikethrough, class: "md-strike" },
  { tag: t.link, class: "md-link" },
  { tag: t.url, class: "md-url" },
  { tag: t.monospace, class: "md-code" },
  { tag: t.quote, class: "md-quote" },
  { tag: [t.processingInstruction, t.meta, t.contentSeparator], class: "md-mark" },
]);

// Marks each `#` heading line with cm-h1 to cm-h4, so styles.css can size the
// whole line and keep it on the 28px grid. Setext headings only get colors,
// so typing `-` under a paragraph doesn't make it jump in size.
const headingLines = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = headingDecorations(view);
    }

    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.viewportChanged ||
        syntaxTree(update.startState) !== syntaxTree(update.state)
      ) {
        this.decorations = headingDecorations(update.view);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

function headingDecorations(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from,
      to,
      enter(node) {
        const level = /^ATXHeading(\d)$/.exec(node.name)?.[1];
        if (!level) return;
        const lineStart = view.state.doc.lineAt(node.from).from;
        const className = `cm-h${Math.min(Number(level), 4)}${lineStart === 0 ? " cm-first" : ""}`;
        builder.add(lineStart, lineStart, Decoration.line({ class: className }));
        return false;
      },
    });
  }
  return builder.finish();
}

// Opens an editor on the note for `date` inside `parent`, calls `onChange`
// with the text after every edit, and returns functions that close it and
// that picks images to attach after the cursor's line.
export function createLoggerEditor(
  parent: HTMLElement,
  date: string,
  contents: string,
  onChange: (contents: string) => void,
): { destroy: () => void; attach: () => void } {
  const attach = attachments(date);
  const view = new EditorView({
    parent,
    doc: contents,
    extensions: [
      history(),
      keymap.of([...markdownKeymap, ...defaultKeymap, ...historyKeymap]),
      markdownLanguage,
      syntaxHighlighting(highlightStyle),
      headingLines,
      pasteHandling(date),
      attach.extensions,
      EditorView.lineWrapping,
      // CodeMirror turns these off by default; prose on a phone needs them.
      EditorView.contentAttributes.of({
        spellcheck: "true",
        autocorrect: "on",
        autocapitalize: "sentences",
      }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) onChange(update.state.doc.toString());
      }),
    ],
  });

  view.focus();

  return { destroy: () => view.destroy(), attach: () => attach.attach(view) };
}
