export type LoggerNote = {
  title: string;
  contents: string;
};

export type LoggerLinkPreview = {
  title: string;
};

export type LoggerImageUploadRequest = {
  type: string;
  size: number;
};

export type LoggerImageUpload = {
  url: string;
};

/** The `/api/admin/logger/images/<name>` URL of an image the note embeds as ![[name]]. */
export function loggerImageURL(name: string): string {
  return `/api/admin/logger/images/${encodeURIComponent(name)}`;
}
