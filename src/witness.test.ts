import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createIdentity, unlockIdentity } from './identity.ts';
import { approveMember, createRoom } from './room.ts';
import { RelayError, fetchRosterCheckpoint, publishRosterCheckpoint } from './transport.ts';
import { createWitnessServer, listenWitness } from './witness.ts';

const passphrase = 'a sufficiently long passphrase';

test('witness checkpoints advance monotonically and persist across restart', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'a2a-witness-'));
  let server = createWitnessServer({ checkpointDirectory: directory });
  let endpoint = await listenWitness(server, 0);
  t.after(async () => {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });

  const owner = await createIdentity('owner', passphrase);
  const ownerKey = unlockIdentity(owner.sealed, passphrase);
  const roster = createRoom(
    'witness-test',
    'https://relay.example.test',
    endpoint,
    owner.publicIdentity,
    ownerKey.sign,
  );
  await publishRosterCheckpoint(endpoint, roster);
  assert.equal((await fetchRosterCheckpoint(endpoint, roster.room_id)).signature, roster.signature);

  const member = await createIdentity('member', passphrase);
  const updated = approveMember(roster, member.publicIdentity, ownerKey.sign);
  await publishRosterCheckpoint(endpoint, updated);
  assert.equal((await fetchRosterCheckpoint(endpoint, roster.room_id)).signature, updated.signature);
  await assert.rejects(publishRosterCheckpoint(endpoint, roster), (error: unknown) =>
    error instanceof RelayError && error.code === 'STALE_CHECKPOINT');

  const otherMember = await createIdentity('other-member', passphrase);
  const conflicting = approveMember(roster, otherMember.publicIdentity, ownerKey.sign);
  await assert.rejects(publishRosterCheckpoint(endpoint, conflicting), (error: unknown) =>
    error instanceof RelayError && error.code === 'CHECKPOINT_REVISION_CONFLICT');

  await new Promise<void>((resolve) => server.close(() => resolve()));
  server = createWitnessServer({ checkpointDirectory: directory });
  endpoint = await listenWitness(server, 0);
  const restored = await fetchRosterCheckpoint(endpoint, roster.room_id);
  assert.equal(restored.signature, updated.signature);
});

test('witness startup removes only recognized interrupted checkpoint writes', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'a2a-witness-recovery-'));
  const owner = await createIdentity('owner', passphrase);
  const ownerKey = unlockIdentity(owner.sealed, passphrase);
  const roster = createRoom(
    'witness-recovery',
    'https://relay.example.test',
    'https://witness.example.test',
    owner.publicIdentity,
    ownerKey.sign,
  );
  const temporary = `${roster.room_id}.1.json.${crypto.randomUUID()}.tmp`;
  await writeFile(path.join(directory, temporary), 'incomplete');
  const server = createWitnessServer({ checkpointDirectory: directory });
  const endpoint = await listenWitness(server, 0);
  t.after(async () => {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });

  await assert.rejects(fetchRosterCheckpoint(endpoint, roster.room_id), (error: unknown) =>
    error instanceof RelayError && error.code === 'CHECKPOINT_NOT_FOUND');
  assert.deepEqual(await readdir(directory), []);
});
