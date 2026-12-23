// The tab title is the only status the logger shows: it says when the note or
// a pasted image could not be saved.
const failures = { note: false, image: false };

export function reportSaved(kind: keyof typeof failures, saved: boolean) {
  failures[kind] = !saved;
  document.title = failures.note
    ? "Logger · not saved"
    : failures.image
      ? "Logger · image not saved"
      : "Logger";
}
