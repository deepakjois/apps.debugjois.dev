import { createError, getRouterParam } from "nitro/h3";
import { getLoggerImageURL } from "../../../../../apps/logger/dailyLog";
import { defineAdminHandler } from "../../../../../core/adminHandler";

// Redirects to a presigned S3 copy of the image, because Lambda can't return
// more than 6 MB. The URL lasts an hour; browsers may reuse the redirect for
// ten minutes, and `private` keeps CloudFront from caching it for others.
export default defineAdminHandler(async (event) => {
  const url = await getLoggerImageURL(getRouterParam(event, "name", { decode: true }) ?? "");
  if (!url) {
    throw createError({ statusCode: 404, statusMessage: "No image has that name." });
  }
  return new Response(null, {
    status: 302,
    headers: { location: url, "cache-control": "private, max-age=600" },
  });
});
