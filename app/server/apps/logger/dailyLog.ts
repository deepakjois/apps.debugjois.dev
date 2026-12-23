import type {
  LoggerImageUpload,
  LoggerImageUploadRequest,
  LoggerNote,
} from "#/apps/logger/contract";
import { invokeBackendLambda } from "../../core/backendLambda";

type LoggerLambdaResponse = {
  title: string;
  contents: string;
};

export async function getLoggerNote(): Promise<LoggerNote> {
  const response = await invokeBackendLambda<LoggerLambdaResponse>({ action: "get-daily-log" });
  return decodeLoggerResponse(response);
}

export async function saveLoggerNote(note: LoggerNote): Promise<LoggerNote> {
  const response = await invokeBackendLambda<LoggerLambdaResponse>({
    action: "post-daily-log",
    title: note.title,
    contents: Buffer.from(note.contents, "utf8").toString("base64"),
  });
  return decodeLoggerResponse(response);
}

/** A short-lived URL that serves the image the note embeds as ![[name]], or null when Drive has none. */
export async function getLoggerImageURL(name: string): Promise<string | null> {
  const { url } = await invokeBackendLambda<LoggerImageUpload>({
    action: "get-daily-log-image",
    name,
  });
  return url || null;
}

/** A presigned URL that accepts one PUT of the image's bytes, which `saveLoggerImage` then stores. */
export function createLoggerImageUpload(
  name: string,
  { type, size }: LoggerImageUploadRequest,
): Promise<LoggerImageUpload> {
  return invokeBackendLambda<LoggerImageUpload>({
    action: "create-daily-log-image-upload",
    name,
    content_type: type,
    size,
  });
}

export function saveLoggerImage(name: string): Promise<{ name: string }> {
  return invokeBackendLambda<{ name: string }>({ action: "save-daily-log-image", name });
}

function decodeLoggerResponse(response: LoggerLambdaResponse): LoggerNote {
  return {
    title: response.title,
    contents: response.contents ? Buffer.from(response.contents, "base64").toString("utf8") : "",
  };
}
