import { getRouterParam } from "nitro/h3";
import { saveLoggerImage } from "../../../../../apps/logger/dailyLog";
import { defineAdminHandler } from "../../../../../core/adminHandler";

// Moves the image uploaded to the URL from upload-url into Google Drive.
export default defineAdminHandler((event) =>
  saveLoggerImage(getRouterParam(event, "name", { decode: true }) ?? ""),
);
