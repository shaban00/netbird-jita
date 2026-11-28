import { withExclusiveLock } from "../db/index.js";

const queues = new Map<string, Promise<unknown>>();
const MAX_HELD_LOCKS = 5;
let held = 0;
const waiting: Array<() => void> = [];

async function acquireSlot(): Promise<void> {
  if (held < MAX_HELD_LOCKS) {
    held++;
    return;
  }
  await new Promise<void>((resolve) => waiting.push(resolve));
}

function releaseSlot() {
  const next = waiting.shift();
  if (next) next(); // hand the slot straight over
  else held--;
}

export function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(async () => {
    let result!: T;
    await acquireSlot();
    try {
      const locked = await withExclusiveLock(`netbird-jita:${key}`, async () => {
        result = await fn();
      });
      if (!locked) throw new Error("Another request like this is being processed. Try again in a moment.");
      return result;
    } finally {
      releaseSlot();
    }
  });
  const tail = run.catch(() => undefined);
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}
