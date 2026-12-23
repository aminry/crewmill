import type { BuilderSeat, Role } from './project-types.ts';

/**
 * The label that marks a session the review runner started for one review
 * (review-runner.ts), whatever its role: a G5 or G6 session that ends with
 * its review, unlike a standing seat of the same role.
 */
export const REVIEW_LABEL = 'review';

/**
 * The role a seat's second session runs under. A session, its
 * roster row, handover, claims and pull requests are all kept by role, so a
 * second session beside one whose pull request waits gets a role of its own,
 * and every notice still reaches the session that owns the pull request.
 */
export const secondSeat = <Seat extends BuilderSeat>(seat: Seat): Seat => ({
  ...seat,
  role: `${seat.role}-2`,
  row: `${seat.row} 2`,
  key: `${seat.key}2`,
});

/** Every builder role: the configured seats first, then their second sessions'. */
export const withSecondSeats = <Seat extends BuilderSeat>(
  seats: readonly Seat[],
): Seat[] => [...seats, ...seats.map(secondSeat)];

/** Define every derived role lookup from the same configured seats. */
export function deriveProjectRoles<Seat extends BuilderSeat>(
  configured: readonly Seat[],
  gates: { quality: string; security: string },
) {
  const seats = withSecondSeats(configured);
  const builders = seats.map((seat) => seat.role as Seat['role']);
  const seatRoles = new Map<string, string>(
    configured.flatMap((seat): [string, string][] => [
      [seat.role, seat.role],
      [secondSeat(seat).role, seat.role],
    ]),
  );
  const paired = new Map<string, string>(
    configured.flatMap((seat): [string, string][] => [
      [seat.role, secondSeat(seat).role],
      [secondSeat(seat).role, seat.role],
    ]),
  );
  const gateRoles = {
    'release-manager': 'releaseManager',
    [gates.security]: 'securityReviewer',
    [gates.quality]: 'qualityReviewer',
  } as const;
  const gateRows = {
    'release-manager': 'Release manager',
    [gates.security]: 'G6 security reviewer',
    [gates.quality]: 'G5 reviewer',
  } as const;
  const labels = {
    lead: undefined,
    releaseManager: 'release-manager',
    securityReviewer: gates.security,
    qualityReviewer: gates.quality,
    ...Object.fromEntries(seats.map((seat) => [seat.key, seat.role])),
  } as Readonly<Record<Role, string | undefined>>;
  const keys: Readonly<Record<string, Role>> = {
    ...gateRoles,
    ...Object.fromEntries(seats.map((seat) => [seat.role, seat.key as Role])),
  };
  const names: Readonly<Record<string, Role>> = Object.freeze({
    lead: 'lead',
    rm: 'releaseManager',
    'release-manager': 'releaseManager',
    g6: 'securityReviewer',
    [gates.security]: 'securityReviewer',
    g5: 'qualityReviewer',
    [gates.quality]: 'qualityReviewer',
    ...Object.fromEntries(seats.map((seat) => [seat.role, seat.key as Role])),
  });
  const rows: Record<string, string> = {
    ...gateRows,
    ...Object.fromEntries(seats.map((seat) => [seat.role, seat.row])),
  };
  const rosterKeys = new Map<string, Role>([
    ['Lead', 'lead'],
    ...Object.entries(rows).map(([label, row]): [string, Role] => [
      row,
      keys[label]!,
    ]),
  ]);
  const noticeRoles: Readonly<Record<string, string>> = {
    ...Object.fromEntries(builders.map((role) => [role, role])),
    'release-manager': 'rm',
    [gates.security]: 'g6',
    [gates.quality]: 'g5',
  };
  return {
    BUILDERS: builders,
    /** The configured seat a builder role belongs to; any other role is itself. */
    seatOf: (role: string): string => seatRoles.get(role) ?? role,
    /** The role of the same seat's other session, for a builder role. */
    pairedRole: (role: string): string | undefined => paired.get(role),
    isBuilderRole: (role: string): role is Seat['role'] =>
      builders.some((builder) => builder === role),
    ROLE_LABEL: labels,
    ROLE_NAMES: names,
    ROW: rows,
    GATE_ROLES: gateRoles as Readonly<Record<string, Role>>,
    KEY: keys,
    NOTICE_ROLES: noticeRoles,
    WRITER_ROLES: ['lead', 'rm', 'g5', 'g6', ...builders] as const,
    rosterRoleFor: (label: string): Role | undefined =>
      /^Release manager \(RM \d+\)$/.test(label)
        ? 'releaseManager'
        : rosterKeys.get(label),
  };
}
