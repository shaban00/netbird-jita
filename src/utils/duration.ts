/** The longest any single request, grant, or extension can be: 7 days (the longest dropdown choice). */
const MAX_DURATION_MINUTES = 7 * 24 * 60;
/** The longest a grant can last in total, from approval to expiry, however often it is extended. */
export const MAX_GRANT_LIFETIME_MINUTES = 7 * 24 * 60;

export function parseDurationToMinutes(input: string): number {
  const match = input.trim().match(/^(\d+)(m|h|d)?$/i);
  if (!match) throw new Error(`Invalid duration: ${input}. Use 30m, 2h, or 1d.`);
  const amount = Number(match[1]);
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new Error(`Invalid duration: ${input}. Duration must be greater than zero.`);
  }
  const unit = (match[2] ?? "m").toLowerCase();
  const minutes = unit === "m" ? amount : unit === "h" ? amount * 60 : unit === "d" ? amount * 60 * 24 : NaN;
  if (Number.isNaN(minutes)) throw new Error(`Invalid duration unit: ${unit}`);
  if (minutes > MAX_DURATION_MINUTES) throw new Error(`Durations can be at most ${durationLabel(MAX_DURATION_MINUTES)}.`);
  return minutes;
}

export function minutesFromNow(minutes: number): Date {
  return new Date(Date.now() + minutes * 60_000);
}

/** "1 hour", "4 hours", "1 day", "1 hour 30 minutes". */
export function durationLabel(minutes: number): string {
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  if (minutes % 1440 === 0) return unit(minutes / 1440, "day");
  if (minutes < 60) return unit(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${unit(hours, "hour")} ${unit(minutes % 60, "minute")}` : unit(hours, "hour");
}
