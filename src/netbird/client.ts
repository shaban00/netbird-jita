import { env } from "../config/env.js";
import { elapsedMs, errorFields, logger } from "../utils/logger.js";

const TIMEOUT_MS = 15_000;

export class NetBirdApiError extends Error {
  constructor(public method: string, public path: string, public status: number, public responseBody: string) {
    super(`NetBird API ${method} ${path} failed with ${status}.`);
    this.name = "NetBirdApiError";
  }
}

async function request<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown): Promise<T> {
  const startedAt = process.hrtime.bigint();
  const logPayload = { component: "netbird_api", method, path };
  try {
    const res = await fetch(env.NETBIRD_URL + path, {
      method,
      headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Token ${env.NETBIRD_TOKEN}` },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    const durationMs = elapsedMs(startedAt);
    const text = res.status === 204 ? "" : await res.text();

    if (!res.ok) {
      logger.warn({ ...logPayload, status: res.status, durationMs, responseBody: text.slice(0, 1000) }, "NetBird API request failed");
      throw new NetBirdApiError(method, path, res.status, text);
    }
    if (method === "GET") logger.debug({ ...logPayload, status: res.status, durationMs }, "NetBird API request succeeded");
    else logger.info({ ...logPayload, status: res.status, durationMs }, "NetBird API write succeeded");
    return (text ? JSON.parse(text) : undefined) as T;
  } catch (error) {
    if (!(error instanceof NetBirdApiError)) {
      logger.error({ ...logPayload, durationMs: elapsedMs(startedAt), error: errorFields(error) }, "NetBird API request crashed");
    }
    throw error;
  }
}

export const netbird = {
  get: <T>(path: string) => request<T>("GET", path),
  post: <T>(path: string, body: unknown) => request<T>("POST", path, body),
  put: <T>(path: string, body: unknown) => request<T>("PUT", path, body),
  delete: (path: string) => request<void>("DELETE", path)
};
