import type { Role } from "../config/roles.js";

export const COMMANDS = [
  { name: "help", role: "none", description: "show your role and the commands you can run" },
  { name: "request", role: "user", description: "request temporary access" },
  { name: "requests", role: "user", description: "view, reassign, or cancel your pending and active requests" },
  { name: "approvals", role: "admin", description: "review requests assigned to you" },
  { name: "grant", role: "admin", description: "directly grant temporary access to any NetBird peer" },
  { name: "grants", role: "admin", description: "view and revoke live temporary grants" },
  { name: "profiles", role: "admin", description: "manage the access profiles users can request" },
  { name: "users", role: "admin", description: "see who can use the bot and change their roles" }
] as const satisfies ReadonlyArray<{ name: string; role: Role; description: string }>;

export type CommandName = (typeof COMMANDS)[number]["name"];

