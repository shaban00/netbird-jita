import { netbird } from "./client.js";
import { userText } from "../utils/slack-format.js";
import { jsonList } from "../utils/json-list.js";
import { unwrapList, type NetBirdObject } from "./types.js";

export type PostureCheck = { id: string; name: string };

/** All posture checks defined in NetBird (Access Control → Posture Checks). */
export async function listPostureChecks(): Promise<NetBirdObject[]> {
  return unwrapList(await netbird.get<any>("/api/posture-checks"));
}

export function parsePostureChecks(value: unknown): PostureCheck[] {
  return jsonList(value)
    .filter((c: any) => c && typeof c.id === "string" && c.id)
    .map((c: any) => ({ id: c.id, name: typeof c.name === "string" && c.name ? c.name : c.id }));
}

export function postureCheckNames(checks: PostureCheck[] | undefined | null): string | undefined {
  return checks?.length ? checks.map((c) => userText(c.name)).join(", ") : undefined;
}
