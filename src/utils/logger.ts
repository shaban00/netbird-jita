import pino from "pino";
import { env } from "../config/env.js";

export const logger = pino({
  level: env.LOG_LEVEL,
  base: { service: "netbird-jita" },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: ["token", "*.token", "headers.authorization", "*.headers.authorization", "body.token", "body.text"],
    censor: "[redacted]"
  }
});

export function elapsedMs(startedAt: bigint): number {
  return Number((process.hrtime.bigint() - startedAt) / 1_000_000n);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const GENERIC_ERROR = "Something went wrong on the bot's side. Try again, or ask an admin to check the bot logs.";

export function userMessage(error: unknown): string {
  if (!(error instanceof Error)) return GENERIC_ERROR;
  if (error.name === "TimeoutError" || error.name === "AbortError") return "NetBird didn't answer in time. Try again in a moment.";
  if (/expired_trigger_id/.test(error.message)) return "Slack took too long to deliver that, so the form couldn't open. Please try again.";
  const code = (error as { code?: unknown }).code;
  if (["SyntaxError", "TypeError", "RangeError", "ReferenceError"].includes(error.name)
    || typeof code === "string" || typeof code === "number"
    || /SQLITE|ECONN|ENOTFOUND|EAI_AGAIN|duplicate key|violates|does not exist|password authentication/i.test(error.message)) {
    return GENERIC_ERROR;
  }
  return error.message;
}

export function errorFields(error: unknown): { message: string; name?: string; stack?: string } {
  if (error instanceof Error) {
    return { message: error.message, name: error.name, stack: env.NODE_ENV === "production" ? undefined : error.stack };
  }
  return { message: String(error) };
}
