import { readRoster, type Roster } from '../product.ts';
import { BUILDER_SEATS, type BuilderKey } from '../builders.ts';
import type { Role } from '../schema.ts';

const ROLE: Record<keyof Roster, Role> = {
  lead: 'lead',
  releaseManager: 'rm',
  securityReviewer: 'g6',
  qualityReviewer: 'g5',
  ...(Object.fromEntries(
    BUILDER_SEATS.map((seat) => [seat.key, seat.role]),
  ) as Record<BuilderKey, Role>),
};

export const rosterRole = (key: keyof Roster) => ROLE[key];

/** Each current agent ID with its factory role; empty when the private roster is unreadable. */
export function rosterRoles(roster: Roster | null = readRoster()) {
  const roles = new Map<string, Role>();
  for (const [key, id] of Object.entries(roster ?? {})) {
    const role = rosterRole(key as keyof Roster);
    if (id && role) roles.set(id, role);
  }
  return roles;
}
