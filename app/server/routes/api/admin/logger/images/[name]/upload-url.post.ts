import { createError, getRouterParam, readBody } from "nitro/h3";
import type { LoggerImageUploadRequest } from "#/apps/logger/contract";
import { createLoggerImageUpload } from "../../../../../../apps/logger/dailyLog";
import { defineAdminHandler } from "../../../../../../core/adminHandler";

export default defineAdminHandler(async (event) => {
  const body = await readBody<Partial<LoggerImageUploadRequest>>(event);
  if (typeof body?.type !== "string" || typeof body.size !== "number") {
    throw createError({ statusCode: 400, statusMessage: "The image type and size are required." });
  }
  return createLoggerImageUpload(getRouterParam(event, "name", { decode: true }) ?? "", {
    type: body.type,
    size: body.size,
  });
});
