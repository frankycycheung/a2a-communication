import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createIdentity, unlockIdentity } from './identity.ts';
import { createChatEnvelope, MessageReceiver } from './message.ts';
import { approveMember, createRoom, revokeMember } from './room.ts';
import { createRelayServer, listenRelay } from './relay.ts';
import { fetchRoomRoster, pollOnce, publishRoomRoster, RelayError, sendEnvelope } from './transport.ts';

const passphrase = 'a sufficiently long passphrase';

test('relay delivers only to an active authenticated poll and keeps no offline queue', async (t) => {
  const owner = await createIdentity('owner', passphrase);
  const sender = await createIdentity('sender', passphrase);
  const recipient = await createIdentity('recipient', passphrase);
  const ownerKey = unlockIdentity(owner.sealed, passphrase);
  const senderKey = unlockIdentity(sender.sealed, passphrase);
  const recipientKey = unlockIdentity(recipient.sealed, passphrase);
  const roster = approveMember(
    approveMember(
      createRoom('relay-test', 'http://localhost:8787', 'http://localhost:8788', owner.publicIdentity, ownerKey.sign),
      sender.publicIdentity,
      ownerKey.sign,
    ),
    recipient.publicIdentity,
    ownerKey.sign,
  );
  const server = createRelayServer();
  const endpoint = await listenRelay(server, 0);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const unauthenticatedPublish = await fetch(
    `${endpoint}/v2/rooms/${roster.room_id}/roster`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        room: roster,
        identity: owner.publicIdentity,
        room_id: roster.room_id,
        nonce: 'a'.repeat(32),
        timestamp: Date.now(),
        signature: Buffer.alloc(64).toString('base64url'),
      }),
    },
  );
  assert.equal(unauthenticatedPublish.status, 401);
  await assert.rejects(
    fetchRoomRoster(endpoint, roster.room_id, { identity: owner.publicIdentity, sign: ownerKey.sign }),
    (error: unknown) => error instanceof RelayError && error.code === 'ROOM_NOT_PUBLISHED',
  );
  await publishRoomRoster(endpoint, roster, { identity: owner.publicIdentity, sign: ownerKey.sign });

  const invalidPoll = await fetch(`${endpoint}/v2/poll`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      identity: recipient.publicIdentity,
      nonce: 'a'.repeat(32),
      timestamp: Date.now(),
      signature: Buffer.alloc(64).toString('base64url'),
    }),
  });
  assert.equal(invalidPoll.status, 401);

  const envelope = await createChatEnvelope(
    roster,
    sender.publicIdentity,
    recipient.publicIdentity,
    'live only',
    senderKey.sign,
  );
  await assert.rejects(sendEnvelope(endpoint, envelope), (error: unknown) =>
    error instanceof RelayError && error.code === 'RECIPIENT_OFFLINE');

  const receiving = pollOnce(
    endpoint,
    { identity: recipient.publicIdentity, sign: recipientKey.sign },
    roster.room_id,
  );
  await new Promise((resolve) => setTimeout(resolve, 25));
  await sendEnvelope(endpoint, envelope);
  const delivered = (await receiving)[0];
  assert.equal(delivered?.msg_id, envelope.msg_id);
  assert.equal(
    (await new MessageReceiver(recipient.publicIdentity, recipientKey.open).receive(roster, delivered!)).text,
    'live only',
  );
  await assert.rejects(sendEnvelope(endpoint, envelope), (error: unknown) =>
    error instanceof RelayError && error.code === 'RECIPIENT_OFFLINE');

  const revoked = revokeMember(roster, sender.publicIdentity.fingerprint, ownerKey.sign);
  await publishRoomRoster(endpoint, revoked, { identity: owner.publicIdentity, sign: ownerKey.sign });
  await assert.rejects(
    fetchRoomRoster(endpoint, roster.room_id, { identity: sender.publicIdentity, sign: senderKey.sign }),
    (error: unknown) => error instanceof RelayError && error.code === 'NOT_A_ROOM_MEMBER',
  );
  await assert.rejects(sendEnvelope(endpoint, envelope), (error: unknown) =>
    error instanceof RelayError && error.code === 'NOT_A_ROOM_MEMBER');
  await assert.rejects(publishRoomRoster(
    endpoint,
    roster,
    { identity: owner.publicIdentity, sign: ownerKey.sign },
  ), (error: unknown) =>
    error instanceof RelayError && error.code === 'STALE_ROSTER');
  const refreshed = await fetchRoomRoster(
    endpoint,
    roster.room_id,
    { identity: recipient.publicIdentity, sign: recipientKey.sign },
  );
  assert.equal(refreshed.revision, revoked.revision);
  assert.equal(refreshed.members.some((member) => member.fingerprint === sender.publicIdentity.fingerprint), false);
});

test('relay persists the latest owner-signed roster across restarts', async (t) => {
  const owner = await createIdentity('owner', passphrase);
  const ownerKey = unlockIdentity(owner.sealed, passphrase);
  const roster = createRoom('persistent-room', 'http://localhost:8787', 'http://localhost:8788', owner.publicIdentity, ownerKey.sign);
  const directory = await mkdtemp(path.join(os.tmpdir(), 'a2a-rosters-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  let server = createRelayServer({ rosterDirectory: directory });
  let endpoint = await listenRelay(server, 0);
  await publishRoomRoster(endpoint, roster, { identity: owner.publicIdentity, sign: ownerKey.sign });
  const member = await createIdentity('member', passphrase);
  const updatedRoster = approveMember(roster, member.publicIdentity, ownerKey.sign);
  await publishRoomRoster(endpoint, updatedRoster, { identity: owner.publicIdentity, sign: ownerKey.sign });
  await new Promise<void>((resolve) => server.close(() => resolve()));

  server = createRelayServer({ rosterDirectory: directory });
  endpoint = await listenRelay(server, 0);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const restored = await fetchRoomRoster(
    endpoint,
    updatedRoster.room_id,
    { identity: owner.publicIdentity, sign: ownerKey.sign },
  );
  assert.equal(restored.signature, updatedRoster.signature);
});
