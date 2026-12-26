import { expect, test } from 'vitest';
import { isCurrentLeadSession, leadOrOwner } from '../lead-check.ts';

const LEAD = 'lead-session';

// A builder session, a session that only claims the lead role, a retired lead,
// a role with no session identity, and a session with no role, on either
// runtime: a standalone session is no owner's shell (issue 311).
const others = [
  { CREWMILL_SESSION_ID: 'builder', FACTORY_AGENT_ROLE: 'realtime' },
  { CREWMILL_SESSION_ID: 'builder', FACTORY_AGENT_ROLE: 'lead' },
  { CREWMILL_SESSION_ID: 'builder' },
  { CREWMILL_SESSION_ID: LEAD },
  { CREWMILL_SESSION_ID: LEAD, FACTORY_AGENT_ROLE: 'realtime' },
  { PASEO_AGENT_ID: 'builder', FACTORY_AGENT_ROLE: 'realtime' },
  { PASEO_AGENT_ID: 'builder', FACTORY_AGENT_ROLE: 'lead' },
  { PASEO_AGENT_ID: 'builder' },
  { PASEO_AGENT_ID: LEAD, FACTORY_AGENT_ROLE: 'realtime' },
  { PASEO_AGENT_ID: LEAD },
  { FACTORY_AGENT_ROLE: 'lead' },
];
const leads = [
  { PASEO_AGENT_ID: LEAD, FACTORY_AGENT_ROLE: 'lead' },
  // The standalone runtime names its sessions by CREWMILL_SESSION_ID.
  { CREWMILL_SESSION_ID: LEAD, FACTORY_AGENT_ROLE: 'lead' },
];

test("the owner's shell and the roster's lead on either runtime pass, and no other caller", () => {
  const lead = () => LEAD;
  expect(leadOrOwner({}, lead)).toBe(true);
  for (const env of leads) expect(leadOrOwner(env, lead)).toBe(true);
  for (const env of others) expect(leadOrOwner(env, lead)).toBe(false);
  // No roster seats no lead.
  for (const env of leads)
    expect(leadOrOwner(env, () => undefined)).toBe(false);
});

test("the owner's shell reads no roster", () => {
  expect(
    leadOrOwner({}, () => {
      throw new Error('read the roster');
    }),
  ).toBe(true);
});

test('only a session is the current lead session, on either runtime', () => {
  expect(isCurrentLeadSession({}, LEAD)).toBe(false);
  for (const env of leads) {
    expect(isCurrentLeadSession(env, LEAD)).toBe(true);
    expect(isCurrentLeadSession(env, undefined)).toBe(false);
  }
  for (const env of others) expect(isCurrentLeadSession(env, LEAD)).toBe(false);
});
