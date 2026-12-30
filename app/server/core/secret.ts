import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { createError } from "nitro/h3";

const ssm = new SSMClient({});
const cache = new Map<string, { value: string; expiresAt: number }>();

export async function readSecret(key: "ADMIN_SESSION_SECRET" | "LINKPREVIEW_API_KEY") {
  const name = process.env[`${key}_PARAMETER`]?.trim();
  let value = process.env[key]?.trim() ?? "";
  if (name) {
    const cached = cache.get(name);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.value;
    }
    const result = await ssm
      .send(new GetParameterCommand({ Name: name, WithDecryption: true }))
      .catch(() => null);
    value = result?.Parameter?.Value?.trim() ?? "";
  } else if (import.meta.env.DEV && key === "ADMIN_SESSION_SECRET" && !value) {
    return "";
  }

  if (key === "ADMIN_SESSION_SECRET" ? value.length < 32 : value.length !== 32) {
    throw createError({ statusCode: 503, statusMessage: "Server credential unavailable." });
  }
  if (name) {
    cache.set(name, { value, expiresAt: Date.now() + 60_000 });
  }
  return value;
}
