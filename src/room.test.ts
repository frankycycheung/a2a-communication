import assert from 'node:assert/strict';
import test from 'node:test';
import { createIdentity, unlockIdentity } from './identity.ts';
import {
  createJoinRequest,
  createRoomInvitation,
  verifyJoinRequest,
  verifyRoomInvitation,
} from './invitation.ts';
import { approveMember, createRoom, revokeMember, verifyRoom } from './room.ts';

const passphrase = 'a sufficiently long passphrase';

async function ownerIdentity() {
  const owner = await createIdentity('owner', passphrase);
  const unlocked = unlockIdentity(owner.sealed, passphrase);
  return { ...owner, sign: unlocked.sign };
}

test('room rosters are owner-signed and membership changes are verifiable', async () => {
  const owner = await ownerIdentity();
  const room = createRoom('team room', 'https://relay.example.test', 'https://witness.example.test', owner.publicIdentity, owner.sign);
  assert.equal(verifyRoom(room), true);

  const agent = await createIdentity('agent', passphrase);
  const approved = approveMember(room, agent.publicIdentity, owner.sign);
  assert.equal(verifyRoom(approved), true);
  assert.equal(approved.revision, 2);
  assert.equal(approved.members.length, 2);

  const revoked = revokeMember(approved, agent.publicIdentity.fingerprint, owner.sign);
  assert.equal(verifyRoom(revoked), true);
  assert.equal(revoked.members.length, 1);
  assert.equal(revoked.revision, 3);
});

test('tampering, duplicate members, owner revocation, and unsafe service URLs are rejected', async () => {
  const owner = await ownerIdentity();
  const room = createRoom('team room', 'https://relay.example.test', 'https://witness.example.test', owner.publicIdentity, owner.sign);
  assert.equal(verifyRoom({ ...room, relay_url: 'https://attacker.example' }), false);
  assert.equal(verifyRoom({ ...room, witness_url: 'https://attacker.example' }), false);
  assert.throws(() => createRoom('team room', 'http://relay.example', 'https://witness.example.test', owner.publicIdentity, owner.sign), /HTTPS/);
  assert.throws(() => createRoom('team room', 'https://relay.example/path', 'https://witness.example.test', owner.publicIdentity, owner.sign), /paths/);
  assert.throws(() => createRoom('team room', 'https://relay.example.test', 'http://witness.example', owner.publicIdentity, owner.sign), /HTTPS/);
  assert.throws(() => createRoom('team room', 'https://relay.example.test', 'https://relay.example.test', owner.publicIdentity, owner.sign), /separate service origins/);
  assert.throws(() => revokeMember(room, owner.publicIdentity.fingerprint, owner.sign), /owner cannot/);
  assert.throws(() => approveMember(room, owner.publicIdentity, owner.sign), /already approved/);
});

test('room invitations expire within 24 hours and bind signed join requests to an identity', async () => {
  const owner = await ownerIdentity();
  const room = createRoom('team room', 'https://relay.example.test', 'https://witness.example.test', owner.publicIdentity, owner.sign);
  const now = Date.now();
  const invitation = createRoomInvitation(room, owner.publicIdentity, owner.sign, 24, now);
  assert.equal(verifyRoomInvitation(invitation, now), true);
  assert.equal(verifyRoomInvitation(invitation, invitation.expires_at), false);
  assert.equal(verifyRoomInvitation({ ...invitation, room_name: 'other room' }, now), false);
  assert.throws(() => createRoomInvitation(room, owner.publicIdentity, owner.sign, 25, now), /1-24 hours/);

  const member = await createIdentity('member', passphrase);
  const memberKeys = unlockIdentity(member.sealed, passphrase);
  assert.throws(
    () => createRoomInvitation(room, member.publicIdentity, memberKeys.sign, 1, now),
    /Only the room owner/,
  );
  const request = createJoinRequest(invitation, member.publicIdentity, memberKeys.sign, now + 1000);
  assert.equal(verifyJoinRequest(request, now + 1000), true);
  assert.equal(verifyJoinRequest({ ...request, identity: owner.publicIdentity }, now + 1000), false);
  assert.throws(
    () => createJoinRequest(invitation, member.publicIdentity, memberKeys.sign, invitation.expires_at),
    /invalid or expired/,
  );
});
