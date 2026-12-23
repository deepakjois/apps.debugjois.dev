import { beforeEach, describe, expect, it, vi } from "vitest";
import getLogger from "../../routes/api/admin/logger.get";
import saveLogger from "../../routes/api/admin/logger.post";
import getImage from "../../routes/api/admin/logger/images/[name].get";
import { signedInCookie } from "../../core/adminSessionTesting";

const dailyLog = vi.hoisted(() => ({
  getLoggerNote: vi.fn(),
  saveLoggerNote: vi.fn(),
  getLoggerImageURL: vi.fn(),
}));
vi.mock("./dailyLog", () => dailyLog);

const note = { title: "2026-09-10.md", contents: "### 2026-09-10\n" };

async function signedInRequest(body?: unknown) {
  return new Request("https://apps.debugjois.dev/api/admin/logger", {
    method: body === undefined ? "GET" : "POST",
    headers: {
      cookie: await signedInCookie(),
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(() => {
  delete process.env.DEV_ADMIN_BYPASS;
  dailyLog.getLoggerNote.mockReset();
  dailyLog.saveLoggerNote.mockReset();
  dailyLog.getLoggerImageURL.mockReset();
});

describe("logger Nitro routes", () => {
  it("loads the note for a signed-in admin", async () => {
    dailyLog.getLoggerNote.mockResolvedValue(note);

    const response = await getLogger.fetch(await signedInRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(note);
  });

  it("passes a validated browser document to the Lambda adapter", async () => {
    dailyLog.saveLoggerNote.mockResolvedValue(note);

    const response = await saveLogger.fetch(await signedInRequest({ ...note, extra: "dropped" }));

    expect(response.status).toBe(200);
    expect(dailyLog.saveLoggerNote).toHaveBeenCalledWith(note);
  });

  it("rejects a document without contents before invoking the backend", async () => {
    const response = await saveLogger.fetch(await signedInRequest({ title: note.title }));

    expect(response.status).toBe(400);
    expect(dailyLog.saveLoggerNote).not.toHaveBeenCalled();
  });

  it("redirects to the image, keeping the redirect out of shared caches", async () => {
    dailyLog.getLoggerImageURL.mockResolvedValue("https://s3.test/images/a.png?X-Amz-Signature=1");

    const response = await getImage.fetch(await signedInRequest());

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://s3.test/images/a.png?X-Amz-Signature=1");
    expect(response.headers.get("cache-control")).toBe("private, max-age=600");
  });

  it("answers 404 for an image Drive doesn't have", async () => {
    dailyLog.getLoggerImageURL.mockResolvedValue(null);

    const response = await getImage.fetch(await signedInRequest());

    expect(response.status).toBe(404);
  });
});
