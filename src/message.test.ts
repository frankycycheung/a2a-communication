import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { createIdentity, unlockIdentity } from './identity.ts';
import {
  createChatEnvelope,
  createAcknowledgementEnvelope,
  createFileChunkEnvelope,
  MessageReceiver,
  validateFileName,
} from './message.ts';
import { approveMember, createRoom } from './room.ts';

const passphrase = 'a sufficiently long passphrase';

test('group roster messages are recipient-encrypted, signed, and replay-protected', async () => {
  const owner = await createIdentity('owner', passphrase);
  const sender = await createIdentity('sender', passphrase);
  const recipient = await createIdentity('recipient', passphrase);
  const ownerKey = unlockIdentity(owner.sealed, passphrase);
  const senderKey = unlockIdentity(sender.sealed, passphrase);
  const recipientKey = unlockIdentity(recipient.sealed, passphrase);
  const baseRoster = createRoom('team', 'https://relay.example.test', 'https://witness.example.test', owner.publicIdentity, ownerKey.sign);
  const roster = approveMember(
    approveMember(baseRoster, sender.publicIdentity, ownerKey.sign),
    recipient.publicIdentity,
    ownerKey.sign,
  );
  const envelope = await createChatEnvelope(
    roster,
    sender.publicIdentity,
    recipient.publicIdentity,
    'Only the recipient can read this.',
    senderKey.sign,
  );
  assert.equal(JSON.stringify(envelope).includes('Only the recipient can read this.'), false);

  const receiver = new MessageReceiver(recipient.publicIdentity, recipientKey.open);
  const received = await receiver.receive(roster, envelope);
  assert.equal(received.type, 'chat.text');
  if (received.type !== 'chat.text') throw new Error('Expected chat text.');
  assert.equal(received.text, 'Only the recipient can read this.');
  await assert.rejects(receiver.receive(roster, envelope), /Duplicate/);
  await assert.rejects(
    new MessageReceiver(recipient.publicIdentity, recipientKey.open, [envelope.msg_id])
      .receive(roster, envelope),
    /Duplicate/,
  );

  const acknowledgement = await createAcknowledgementEnvelope(
    roster,
    recipient.publicIdentity,
    sender.publicIdentity,
    'chat.received',
    envelope.msg_id,
    recipientKey.sign,
  );
  const senderReceiver = new MessageReceiver(sender.publicIdentity, senderKey.open);
  const receivedAcknowledgement = await senderReceiver.receive(roster, acknowledgement);
  assert.equal(receivedAcknowledgement.type, 'delivery.ack');
  if (receivedAcknowledgement.type !== 'delivery.ack') throw new Error('Expected delivery acknowledgement.');
  assert.equal(receivedAcknowledgement.ack_type, 'chat.received');
  assert.equal(receivedAcknowledgement.ack_id, envelope.msg_id);
  await assert.rejects(
    createAcknowledgementEnvelope(
      roster,
      recipient.publicIdentity,
      sender.publicIdentity,
      'chat.received',
      'invalid-id',
      recipientKey.sign,
    ),
    /metadata is invalid/,
  );
});

test('rejects unauthorized senders and altered signatures', async () => {
  const owner = await createIdentity('owner', passphrase);
  const sender = await createIdentity('sender', passphrase);
  const recipient = await createIdentity('recipient', passphrase);
  const outsider = await createIdentity('outsider', passphrase);
  const ownerKey = unlockIdentity(owner.sealed, passphrase);
  const senderKey = unlockIdentity(sender.sealed, passphrase);
  const recipientKey = unlockIdentity(recipient.sealed, passphrase);
  const roster = createRoom('team', 'https://relay.example.test', 'https://witness.example.test', owner.publicIdentity, ownerKey.sign);
  const receiver = new MessageReceiver(recipient.publicIdentity, recipientKey.open);

  await assert.rejects(
    createChatEnvelope(roster, outsider.publicIdentity, recipient.publicIdentity, 'No access', senderKey.sign),
    /not an approved/,
  );
  const approved = approveMember(
    approveMember(roster, sender.publicIdentity, ownerKey.sign),
    recipient.publicIdentity,
    ownerKey.sign,
  );
  const envelope = await createChatEnvelope(
    approved,
    sender.publicIdentity,
    recipient.publicIdentity,
    'Authenticated',
    senderKey.sign,
  );
  await assert.rejects(
    receiver.receive(approved, { ...envelope, to: sender.publicIdentity.fingerprint }),
    /addressed to another/,
  );
  await assert.rejects(
    receiver.receive(approved, { ...envelope, signature: Buffer.alloc(64).toString('base64url') }),
    /signature is invalid/,
  );
});

test('file chunks enforce bounded metadata and safe filenames before staging', async () => {
  const owner = await createIdentity('owner', passphrase);
  const recipient = await createIdentity('recipient', passphrase);
  const ownerKey = unlockIdentity(owner.sealed, passphrase);
  const recipientKey = unlockIdentity(recipient.sealed, passphrase);
  const roster = approveMember(
    createRoom('team', 'https://relay.example.test', 'https://witness.example.test', owner.publicIdentity, ownerKey.sign),
    recipient.publicIdentity,
    ownerKey.sign,
  );
  const data = Buffer.from('small file');
  const envelope = await createFileChunkEnvelope(
    roster,
    owner.publicIdentity,
    recipient.publicIdentity,
    {
      transfer_id: Buffer.alloc(16, 1).toString('base64url'),
      file_name: 'report.txt',
      file_size: data.length,
      chunk_count: 1,
      chunk_index: 0,
      file_sha256: crypto.createHash('sha256').update(data).digest('hex'),
      chunk: data,
    },
    ownerKey.sign,
  );
  const received = await new MessageReceiver(recipient.publicIdentity, recipientKey.open)
    .receive(roster, envelope);
  assert.equal(received.type, 'file.chunk');
  if (received.type !== 'file.chunk') throw new Error('Expected a file chunk.');
  assert.deepEqual(received.chunk, data);
  assert.throws(() => validateFileName('../secret.txt'), /not safe/);
  assert.throws(() => validateFileName('CON.txt'), /not safe/);
  assert.throws(() => validateFileName('CON .txt'), /not safe/);
});
