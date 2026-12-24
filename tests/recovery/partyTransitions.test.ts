import { expect, jest, test } from '@jest/globals';
import { advance, makeHarness, selfId, setupRecoveryFixtures, startAndResetRequests, stompSockets } from './fixtures';

setupRecoveryFixtures();

function sendMemberEvent(type: string, partyId: string, accountId: string) {
  const payload = {
    party_id: partyId, account_id: accountId, account_dn: 'Fixture Member', revision: 1,
    joined_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  };
  stompSockets[0].emit('message', Buffer.from(`MESSAGE\n\n${JSON.stringify({ type: `party.v2.${type}`, payload })}\0`));
}

test('holds the party lock and queues subsequent events until the first transition finishes', async () => {
  const h = makeHarness();
  await startAndResetRequests(h);
  const held = h.holdNext('presence');
  sendMemberEvent('MEMBER_JOINED', h.partyId, 'first');
  sendMemberEvent('MEMBER_JOINED', h.partyId, 'second');
  await advance(0);

  expect(h.client.partyLock.isLocked).toBe(true);
  expect(h.client.party?.members.has('second')).toBe(false);
  held.resolve();
  await advance(0);
  expect(h.client.party?.members.has('second')).toBe(true);
  expect(h.client.partyLock.isLocked).toBe(false);
});

test.each(['MEMBER_LEFT', 'MEMBER_KICKED', 'MEMBER_EXPIRED_AFTER_DISCONNECT'])('%s keeps hidden members out of the refreshed squad', async (type) => {
  const h = makeHarness();
  await startAndResetRequests(h);
  const party = h.client.party!;
  const hidden = '2'.repeat(32);
  sendMemberEvent('MEMBER_JOINED', h.partyId, hidden);
  await advance(0);
  await party.hideMember(hidden);
  const lobby = party.toObject();
  sendMemberEvent('MEMBER_JOINED', h.partyId, 'departing');
  await advance(0);
  jest.spyOn(h.client, 'getRawFortniteParty').mockResolvedValueOnce({ ...lobby, revision: 42 });
  h.requests.length = 0;

  sendMemberEvent(type, h.partyId, 'departing');
  await advance(0);

  expect(h.client.party?.hiddenMemberIds.has(hidden)).toBe(true);
  expect(h.requestsOf('party-patch')).toHaveLength(1);
  expect(h.requestsOf('party-patch')[0].data).toMatchObject({
    revision: 42,
    meta: { update: { 'Default:SquadInformation_j': expect.not.stringContaining(hidden) } },
  });
});

test.each(['MEMBER_LEFT', 'MEMBER_KICKED'])('%s does not patch a replacement party after creation', async (type) => {
  const h = makeHarness({ config: { createParty: true } });
  await startAndResetRequests(h);
  sendMemberEvent('MEMBER_JOINED', h.partyId, 'departing');
  await advance(0);
  h.loseParty();
  h.requests.length = 0;

  sendMemberEvent(type, h.partyId, 'departing');
  await advance(0);

  expect(h.client.party?.eosId).toBeDefined();
  expect(h.client.party?.eosId).not.toBe(h.partyId);
  expect(h.requestsOf('party-patch')).toHaveLength(1);
});

test('leaving without a replacement updates public and private presence', async () => {
  const h = makeHarness();
  await startAndResetRequests(h);
  await h.client.leaveParty(false);

  expect(h.client.party).toBeUndefined();
  const updates = h.requestsOf('presence');
  expect(updates).toHaveLength(2);
  expect(updates[0].data).toMatchObject({ props: { EOS_Platform: h.client.config.platform } });
  expect(updates[0].data).not.toHaveProperty(['props', 'party.joininfodata.286331153']);
  expect(updates[1].data).not.toHaveProperty('party');
});

test('switching parties publishes only the new public party', async () => {
  const h = makeHarness();
  await startAndResetRequests(h);
  await h.client.createParty();

  const updates = h.requestsOf('presence').filter(({ url }) => url.endsWith(encodeURIComponent(h.client.stomp.publicConnectionId!)));
  expect(updates).toHaveLength(1);
  expect(updates[0].data).toHaveProperty(['props', 'party.joininfodata.286331153'], expect.stringContaining(h.client.party!.id));
  expect(h.client.party?.me.id).toBe(selfId);
});

test('logging out from a departure listener prevents further squad patches', async () => {
  const h = makeHarness();
  await startAndResetRequests(h);
  sendMemberEvent('MEMBER_JOINED', h.partyId, 'departing');
  await advance(0);
  h.requests.length = 0;
  h.client.once('party:member:left', () => h.client.logout());

  sendMemberEvent('MEMBER_LEFT', h.partyId, 'departing');
  await advance(0);

  expect(h.client.isReady).toBe(false);
  expect(h.requestsOf('party-patch')).toHaveLength(0);
});
