/** Longest text people can type, so a long value can't push Slack messages over Slack's limits. */
export const MAX_NAME_LENGTH = 50;
export const MAX_DESCRIPTION_LENGTH = 200;
export const MAX_REASON_LENGTH = 500;

/** Refuses text longer than `max` characters. Enforced on the server, not only in the forms. */
export function checkLength(value: string | null | undefined, max: number, what: string): void {
  if ((value ?? "").length > max) throw new Error(`${what} can be at most ${max} characters.`);
}
