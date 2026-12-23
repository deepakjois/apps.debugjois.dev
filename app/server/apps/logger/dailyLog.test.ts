import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeBackendLambda = vi.hoisted(() => vi.fn());
vi.mock("../../core/backendLambda", () => ({ invokeBackendLambda }));

import {
  createLoggerImageUpload,
  getLoggerImageURL,
  getLoggerNote,
  saveLoggerNote,
} from "./dailyLog";

beforeEach(() => invokeBackendLambda.mockReset());

describe("logger Lambda adapter", () => {
  it("loads and decodes the logger note", async () => {
    invokeBackendLambda.mockResolvedValue({
      title: "2026-09-10.md",
      contents: "IyMjIDIwMjYtMDktMTAK",
    });

    await expect(getLoggerNote()).resolves.toEqual({
      title: "2026-09-10.md",
      contents: "### 2026-09-10\n",
    });
    expect(invokeBackendLambda).toHaveBeenCalledWith({ action: "get-daily-log" });
  });

  it("asks the backend for an image URL and treats an empty one as missing", async () => {
    invokeBackendLambda.mockResolvedValueOnce({ url: "https://s3.test/a" });
    invokeBackendLambda.mockResolvedValueOnce({ url: "" });

    await expect(getLoggerImageURL("a b.png")).resolves.toBe("https://s3.test/a");
    await expect(getLoggerImageURL("gone.png")).resolves.toBeNull();
    expect(invokeBackendLambda).toHaveBeenNthCalledWith(1, {
      action: "get-daily-log-image",
      name: "a b.png",
    });
  });

  it("passes an upload's type and size in the backend's field names", async () => {
    invokeBackendLambda.mockResolvedValue({ url: "https://s3.test/put" });

    await expect(
      createLoggerImageUpload("a.png", { type: "image/png", size: 1234 }),
    ).resolves.toEqual({ url: "https://s3.test/put" });
    expect(invokeBackendLambda).toHaveBeenCalledWith({
      action: "create-daily-log-image-upload",
      name: "a.png",
      content_type: "image/png",
      size: 1234,
    });
  });

  it("encodes Markdown when saving", async () => {
    invokeBackendLambda.mockResolvedValue({ title: "2026-09-10.md", contents: "aGVsbG8=" });

    await expect(saveLoggerNote({ title: "2026-09-10.md", contents: "hello" })).resolves.toEqual({
      title: "2026-09-10.md",
      contents: "hello",
    });
    expect(invokeBackendLambda).toHaveBeenCalledWith({
      action: "post-daily-log",
      title: "2026-09-10.md",
      contents: "aGVsbG8=",
    });
  });
});
