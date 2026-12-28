// Attaching images by picking files or dropping them on the note.
// Both insert the same ![[name]] embeds as a paste, after the paragraph they
// land on, so they never split one.
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { attachFiles } from "./paste";

const isImage = (file: File) => file.type.startsWith("image/");

// One hidden file input per editor. `open` remembers where the picked files
// go, mapped through edits made while the picker is open.
function filePicker(date: string) {
  return ViewPlugin.fromClass(
    class {
      input = document.createElement("input");
      at = 0;

      constructor(readonly view: EditorView) {
        Object.assign(this.input, { type: "file", accept: "image/*", multiple: true });
        this.input.className = "logger-attach-input";
        this.input.hidden = true;
        this.input.addEventListener("change", () => {
          const files = Array.from(this.input.files ?? []).filter(isImage);
          this.input.value = "";
          if (files.length) attachFiles(view, files, date, this.at, this.at);
          view.focus();
        });
        view.dom.append(this.input);
      }

      update(update: ViewUpdate) {
        if (update.docChanged) this.at = update.changes.mapPos(this.at);
      }

      open(at: number) {
        this.at = at;
        this.input.click();
      }

      destroy() {
        this.input.remove();
      }
    },
  );
}

// While files are dragged over the note, a line in the gap below the
// paragraph under the pointer shows where they will land.
function dropFiles(date: string) {
  let marker: HTMLDivElement | null = null;
  const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files") ?? false;
  const target = (view: EditorView, event: DragEvent) => {
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
    return view.state.doc.lineAt(pos).to;
  };
  const hide = (view: EditorView) => {
    view.dom.classList.remove("is-file-drag");
    marker?.remove();
    marker = null;
  };
  return EditorView.domEventHandlers({
    dragover(event, view) {
      if (!hasFiles(event)) return false;
      event.preventDefault();
      view.dom.classList.add("is-file-drag");
      const block = view.lineBlockAt(target(view, event));
      const editor = view.dom.getBoundingClientRect();
      const content = view.contentDOM.getBoundingClientRect();
      const style = getComputedStyle(view.contentDOM);
      marker ??= view.dom.appendChild(document.createElement("div"));
      marker.className = "cm-attach-drop-marker";
      Object.assign(marker.style, {
        top: `${view.documentTop + block.bottom + view.defaultLineHeight / 2 - editor.top}px`,
        left: `${content.left - editor.left + parseFloat(style.paddingLeft)}px`,
        width: `${content.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)}px`,
      });
      return true;
    },
    dragleave(event, view) {
      if (!(event.relatedTarget instanceof Node && view.dom.contains(event.relatedTarget))) {
        hide(view);
      }
      return false;
    },
    drop(event, view) {
      const files = Array.from(event.dataTransfer?.files ?? []).filter(isImage);
      hide(view);
      if (!files.length) return false;
      event.preventDefault();
      const at = target(view, event);
      attachFiles(view, files, date, at, at);
      view.focus();
      return true;
    },
  });
}

// The editor extensions, and `attach`, which picks files to go after the
// cursor's paragraph.
export function attachments(date: string) {
  const picker = filePicker(date);
  const attach = (view: EditorView) => {
    view.plugin(picker)?.open(view.state.doc.lineAt(view.state.selection.main.head).to);
  };
  return { extensions: [picker, dropFiles(date)], attach };
}
