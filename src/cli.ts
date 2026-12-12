#!/usr/bin/env node
import { lstat, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import https from 'node:https';
import { stdin, stdout } from 'node:process';
import { createIdentity, type PublicIdentity, type SealedIdentity, readPublicIdentity, unlockIdentity } from './identity.ts';
import { approveMember, createRoom, revokeMember, verifyRoom, type RoomRoster } from './room.ts';
import {
  createJoinRequest,
  createRoomInvitation,
  verifyJoinRequest,
  verifyRoomInvitation,
  type RoomInvitation,
  type RoomJoinRequest,
} from './invitation.ts';
import {
  createChatEnvelope,
  createAcknowledgementEnvelope,
  createFileChunkEnvelope,
  FILE_CHUNK_BYTES,
  MAX_FILE_BYTES,
  MessageReceiver,
  validateFileName,
  type AcknowledgementType,
  type ChatEnvelope,
  type ReceivedFileChunk,
} from './message.ts';
import { createRelayServer, createSecureRelayServer } from './relay.ts';
import { createSecureWitnessServer, createWitnessServer } from './witness.ts';
import {
  fetchRosterCheckpoint,
  RelayError,
  fetchRoomRoster,
  listen as listenRelay,
  publishRoomRoster,
  publishRosterCheckpoint,
  sendEnvelope,
  sendEnvelopes,
} from './transport.ts';

function dataDirectory(): string {
  return process.env.A2A_HOME || path.join(os.homedir(), '.a2a');
}

async function passphrase(prompt: string): Promise<string> {
  if (process.env.A2A_PASSPHRASE) return process.env.A2A_PASSPHRASE;
  if (!stdin.isTTY) throw new Error('Set A2A_PASSPHRASE for non-interactive use.');
  stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.resume();
  return new Promise((resolve, reject) => {
    let value = '';
    const cleanup = () => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdout.write('\n');
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\u0003') {
          cleanup();
          reject(new Error('Passphrase entry cancelled.'));
          return;
        }
        if (char === '\r' || char === '\n') {
          cleanup();
          resolve(value);
          return;
        }
        if (char === '\u007f' || char === '\b') {
          value = Array.from(value).slice(0, -1).join('');
        } else if (char >= ' ') {
          value += char;
        }
      }
    };
    stdin.on('data', onData);
  });
}

async function saveNewIdentity(name: string): Promise<void> {
  const directory = dataDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, 'identity.json');
  let handle;
  try {
    handle = await open(file, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`Identity already exists at ${file}; refusing to overwrite it.`);
    }
    throw error;
  }
  try {
    const first = await passphrase('Create a passphrase (12+ characters): ');
    const second = await passphrase('Confirm passphrase: ');
    if (first !== second) throw new Error('Passphrases do not match.');
    const { sealed, publicIdentity } = await createIdentity(name, first);
    await handle.writeFile(`${JSON.stringify(sealed, null, 2)}\n`, 'utf8');
    await handle.close();
    console.log(JSON.stringify({ ok: true, identity: publicIdentity }, null, 2));
  } catch (error) {
    await handle.close();
    const { unlink } = await import('node:fs/promises');
    await unlink(file);
    throw error;
  }
}

async function showIdentity(): Promise<void> {
  const file = path.join(dataDirectory(), 'identity.json');
  const sealed = JSON.parse(await readFile(file, 'utf8')) as SealedIdentity;
  console.log(JSON.stringify({ ok: true, identity: readPublicIdentity(sealed) }, null, 2));
}

function flags(args: string[]): Map<string, string> {
  const result = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (!key?.startsWith('--') || value === undefined || value === '') {
      throw new Error(`Expected flag and value, got: ${key ?? ''}`);
    }
    if (result.has(key)) throw new Error(`Duplicate flag: ${key}`);
    result.set(key, value);
  }
  return result;
}

function required(options: Map<string, string>, name: string): string {
  const value = options.get(name);
  if (!value) throw new Error(`Missing required option ${name}.`);
  return value;
}

async function openLocalIdentity(): Promise<{
  publicIdentity: PublicIdentity;
  sign(data: Buffer): Buffer;
}> {
  const file = path.join(dataDirectory(), 'identity.json');
  const sealed = JSON.parse(await readFile(file, 'utf8')) as SealedIdentity;
  return unlockIdentity(sealed, await passphrase('Identity passphrase: '));
}

function roomPath(roomId: string): string {
  if (!/^[A-Za-z0-9_-]{20,30}$/.test(roomId)) throw new Error('Invalid room ID.');
  return path.join(dataDirectory(), 'rooms', `${roomId}.json`);
}

async function writeRoom(roster: RoomRoster): Promise<void> {
  const directory = path.dirname(roomPath(roster.room_id));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const destination = roomPath(roster.room_id);
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(roster, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporary, destination);
  } catch (error) {
    const { unlink } = await import('node:fs/promises');
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

async function writeAndPublishRoom(
  roster: RoomRoster,
  action: string,
  identity: { publicIdentity: PublicIdentity; sign(data: Buffer): Buffer },
): Promise<void> {
  await writeRoom(roster);
  try {
    await publishRosterCheckpoint(roster.witness_url, roster);
    await publishRoomRoster(roster.relay_url, roster, {
      identity: identity.publicIdentity,
      sign: identity.sign,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${action} was saved locally, but its latest signed roster could not be published to both the witness and relay: ${reason}. Retry with room publish --room-id ${roster.room_id}.`,
    );
  }
}

async function readRoom(roomId: string): Promise<RoomRoster> {
  const roster = JSON.parse(await readFile(roomPath(roomId), 'utf8')) as RoomRoster;
  if (!verifyRoom(roster) || roster.room_id !== roomId) {
    throw new Error('Room roster is invalid or has been modified.');
  }
  return roster;
}

async function readFreshRoom(
  roomId: string,
  identity: { publicIdentity: PublicIdentity; sign(data: Buffer): Buffer },
): Promise<RoomRoster> {
  const local = await readRoom(roomId);
  const [checkpoint, current] = await Promise.all([
    fetchRosterCheckpoint(local.witness_url, roomId),
    fetchRoomRoster(local.relay_url, roomId, {
      identity: identity.publicIdentity,
      sign: identity.sign,
    }),
  ]);
  if (checkpoint.owner.fingerprint !== local.owner.fingerprint ||
      checkpoint.name !== local.name || checkpoint.relay_url !== local.relay_url ||
      checkpoint.witness_url !== local.witness_url ||
      checkpoint.revision < local.revision ||
      (checkpoint.revision === local.revision && checkpoint.signature !== local.signature)) {
    throw new RelayError(
      'Witness checkpoint conflicts with or is older than the locally trusted roster.',
      503,
      'WITNESS_ROLLBACK',
    );
  }
  if (current.revision !== checkpoint.revision || current.signature !== checkpoint.signature) {
    throw new RelayError(
      'Relay roster does not match the independent witness checkpoint.',
      503,
      'CHECKPOINT_MISMATCH',
    );
  }
  if (checkpoint.revision > local.revision) await writeRoom(checkpoint);
  return checkpoint;
}

async function createLocalRoom(args: string[]): Promise<void> {
  const options = flags(args);
  const identity = await openLocalIdentity();
  const roster = createRoom(
    required(options, '--name'),
    required(options, '--relay-url'),
    required(options, '--witness-url'),
    identity.publicIdentity,
    identity.sign,
  );
  await writeAndPublishRoom(roster, 'Room creation', identity);
  console.log(JSON.stringify({ ok: true, room: roster }, null, 2));
}

async function approveLocalMember(args: string[]): Promise<void> {
  const options = flags(args);
  const roomId = required(options, '--room-id');
  const memberFile = options.get('--identity-file');
  const requestFile = options.get('--request-file');
  if (!!memberFile === !!requestFile) {
    throw new Error('Provide exactly one of --identity-file or --request-file.');
  }
  const identity = await openLocalIdentity();
  const roster = await readRoom(roomId);
  if (roster.owner.fingerprint !== identity.publicIdentity.fingerprint) {
    throw new Error('Only the local room owner identity can approve members.');
  }
  if (requestFile) {
    const request = JSON.parse(await readFile(requestFile, 'utf8')) as RoomJoinRequest;
    if (!verifyJoinRequest(request)) throw new Error('Join request or invitation is invalid or expired.');
    const invitation = request.invitation;
    if (invitation.room_id !== roomId || invitation.owner.fingerprint !== roster.owner.fingerprint ||
        invitation.room_name !== roster.name || invitation.relay_url !== roster.relay_url ||
        invitation.witness_url !== roster.witness_url) {
      throw new Error('Join request invitation does not match this room.');
    }
    const approvedFingerprint = required(options, '--member-fingerprint');
    if (request.identity.fingerprint !== approvedFingerprint) {
      throw new Error('Join request fingerprint does not match the fingerprint verified by the user.');
    }
    const updated = approveMember(roster, request.identity, identity.sign);
    await consumeInvitation(invitation, request.identity.fingerprint);
    await writeAndPublishRoom(
      updated,
      `Invitation ${invitation.invitation_id} was consumed and the member was approved`,
      identity,
    );
    console.log(JSON.stringify({
      ok: true,
      room: updated,
      invitation_id: invitation.invitation_id,
      approved_fingerprint: request.identity.fingerprint,
    }, null, 2));
    return;
  }
  if (!memberFile) throw new Error('Member identity file is required.');
  const imported = JSON.parse(await readFile(memberFile, 'utf8')) as {
    identity?: PublicIdentity;
  } & Partial<PublicIdentity>;
  const member = imported.identity ?? imported as PublicIdentity;
  const updated = approveMember(roster, member, identity.sign);
  await writeAndPublishRoom(updated, 'Member approval', identity);
  console.log(JSON.stringify({ ok: true, room: updated }, null, 2));
}

async function createInvitation(args: string[]): Promise<void> {
  const options = flags(args);
  const roomId = required(options, '--room-id');
  const destination = required(options, '--out');
  const expiresInHours = Number(options.get('--expires-in-hours') ?? '24');
  const identity = await openLocalIdentity();
  const roster = await readRoom(roomId);
  if (roster.owner.fingerprint !== identity.publicIdentity.fingerprint) {
    throw new Error('Only the local room owner identity can create invitations.');
  }
  const invitation = createRoomInvitation(
    roster,
    identity.publicIdentity,
    identity.sign,
    expiresInHours,
  );
  await writeFile(destination, `${JSON.stringify(invitation, null, 2)}\n`, {
    flag: 'wx',
    mode: 0o600,
  });
  console.log(JSON.stringify({
    ok: true,
    invitation_id: invitation.invitation_id,
    room_id: roomId,
    expires_at: invitation.expires_at,
    exported_to: path.resolve(destination),
  }));
}

async function joinRoom(args: string[]): Promise<void> {
  const options = flags(args);
  const invitationFile = required(options, '--file');
  const expectedOwner = required(options, '--owner-fingerprint');
  const destination = required(options, '--out');
  const invitation = JSON.parse(await readFile(invitationFile, 'utf8')) as RoomInvitation;
  if (!verifyRoomInvitation(invitation)) throw new Error('Invitation is invalid or expired.');
  if (invitation.owner.fingerprint !== expectedOwner) {
    throw new Error('Invitation owner fingerprint does not match the fingerprint verified by the user.');
  }
  const identity = await openLocalIdentity();
  const request = createJoinRequest(invitation, identity.publicIdentity, identity.sign);
  await writeFile(destination, `${JSON.stringify(request, null, 2)}\n`, {
    flag: 'wx',
    mode: 0o600,
  });
  console.log(JSON.stringify({
    ok: true,
    event: 'room-join-request-created',
    room_id: invitation.room_id,
    invitation_id: invitation.invitation_id,
    fingerprint: identity.publicIdentity.fingerprint,
    expires_at: invitation.expires_at,
    request_file: path.resolve(destination),
  }));
}

async function consumeInvitation(
  invitation: RoomInvitation,
  fingerprint: string,
): Promise<void> {
  const directory = path.join(dataDirectory(), 'invitations', 'consumed');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, `${invitation.invitation_id}.json`);
  let handle;
  try {
    handle = await open(file, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error('Invitation has already been used.');
    }
    throw error;
  }
  try {
    await handle.writeFile(`${JSON.stringify({
      invitation_id: invitation.invitation_id,
      room_id: invitation.room_id,
      consumed_at: new Date().toISOString(),
      approved_fingerprint: fingerprint,
    })}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function revokeLocalMember(args: string[]): Promise<void> {
  const options = flags(args);
  const roomId = required(options, '--room-id');
  const fingerprint = required(options, '--fingerprint');
  const identity = await openLocalIdentity();
  const roster = await readRoom(roomId);
  if (roster.owner.fingerprint !== identity.publicIdentity.fingerprint) {
    throw new Error('Only the local room owner identity can revoke members.');
  }
  const updated = revokeMember(roster, fingerprint, identity.sign);
  await writeAndPublishRoom(updated, 'Member revocation', identity);
  console.log(JSON.stringify({ ok: true, room: updated }, null, 2));
}

async function publishLocalRoom(args: string[]): Promise<void> {
  const options = flags(args);
  const roster = await readRoom(required(options, '--room-id'));
  const identity = await openLocalIdentity();
  if (roster.owner.fingerprint !== identity.publicIdentity.fingerprint) {
    throw new Error('Only the local room owner identity can publish a room roster.');
  }
  await publishRosterCheckpoint(roster.witness_url, roster);
  await publishRoomRoster(roster.relay_url, roster, {
    identity: identity.publicIdentity,
    sign: identity.sign,
  });
  console.log(JSON.stringify({
    ok: true,
    room_id: roster.room_id,
    revision: roster.revision,
    checkpoint_published: true,
    published: true,
  }));
}

async function showRoom(args: string[]): Promise<void> {
  const options = flags(args);
  const roster = await readRoom(required(options, '--room-id'));
  console.log(JSON.stringify({ ok: true, room: roster }, null, 2));
}

async function importRoom(args: string[]): Promise<void> {
  const options = flags(args);
  const inputPath = required(options, '--file');
  const expectedOwner = required(options, '--owner-fingerprint');
  const roster = JSON.parse(await readFile(inputPath, 'utf8')) as RoomRoster;
  if (!verifyRoom(roster)) throw new Error('Room roster signature is invalid.');
  if (roster.owner.fingerprint !== expectedOwner) {
    throw new Error('Roster owner fingerprint does not match the fingerprint approved by the user.');
  }
  try {
    const current = await readRoom(roster.room_id);
    if (roster.revision <= current.revision) {
      throw new Error('Imported roster is not newer than the locally stored roster.');
    }
    if (roster.owner.fingerprint !== current.owner.fingerprint ||
        roster.relay_url !== current.relay_url || roster.witness_url !== current.witness_url ||
        roster.name !== current.name) {
      throw new Error('Imported roster changes immutable room identity fields.');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await writeRoom(roster);
  console.log(JSON.stringify({
    ok: true,
    room_id: roster.room_id,
    revision: roster.revision,
    member_count: roster.members.length,
  }));
}

async function exportRoom(args: string[]): Promise<void> {
  const options = flags(args);
  const roster = await readRoom(required(options, '--room-id'));
  const destination = options.get('--out');
  if (destination) {
    await writeFile(destination, `${JSON.stringify(roster, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ ok: true, exported_to: path.resolve(destination) }));
  } else {
    console.log(JSON.stringify({ ok: true, room: roster }, null, 2));
  }
}

async function sendChat(args: string[]): Promise<void> {
  const options = flags(args);
  const roomId = required(options, '--room-id');
  const identity = await openLocalIdentity();
  const roster = await readFreshRoom(roomId, identity);
  const recipientFingerprint = required(options, '--to');
  const recipients = recipientFingerprint === 'all'
    ? roster.members.filter((member) => member.fingerprint !== identity.publicIdentity.fingerprint)
    : roster.members.filter((member) => member.fingerprint === recipientFingerprint);
  if (!recipients.length) throw new Error('No approved recipients selected.');
  const text = required(options, '--text');
  const results = await Promise.all(recipients.map(async (recipient) => {
    try {
      const envelope = await createChatEnvelope(
        roster,
        identity.publicIdentity,
        recipient,
        text,
        identity.sign,
      );
      await sendUntilOnline(roster.relay_url, envelope);
      return {
        fingerprint: recipient.fingerprint,
        ok: true,
        message_id: envelope.msg_id,
        delivery: 'relayed-to-active-poll',
      };
    } catch (error) {
      return {
        fingerprint: recipient.fingerprint,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }));
  const ok = results.every((result) => result.ok);
  console.log(JSON.stringify({
    ok,
    recipients: results,
  }));
  if (!ok) process.exitCode = 1;
}

async function sendFile(args: string[]): Promise<void> {
  const options = flags(args);
  const roomId = required(options, '--room-id');
  const identity = await openLocalIdentity();
  const roster = await readFreshRoom(roomId, identity);
  const recipientFingerprint = required(options, '--to');
  const recipients = recipientFingerprint === 'all'
    ? roster.members.filter((member) => member.fingerprint !== identity.publicIdentity.fingerprint)
    : roster.members.filter((member) => member.fingerprint === recipientFingerprint);
  if (!recipients.length) throw new Error('No approved recipients selected.');
  const source = path.resolve(required(options, '--path'));
  const sourceStat = await lstat(source);
  if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
    throw new Error('Only explicitly selected regular files can be sent.');
  }
  if (sourceStat.size > MAX_FILE_BYTES) throw new Error(`File exceeds the ${MAX_FILE_BYTES}-byte limit.`);
  const sourceHandle = await open(source, 'r');
  let data: Buffer;
  try {
    const openedStat = await sourceHandle.stat();
    if (!openedStat.isFile() || openedStat.size !== sourceStat.size ||
        openedStat.ino !== sourceStat.ino || openedStat.dev !== sourceStat.dev) {
      throw new Error('File changed or was replaced while being opened.');
    }
    data = await sourceHandle.readFile();
  } finally {
    await sourceHandle.close();
  }
  if (data.length !== sourceStat.size) throw new Error('File changed while it was being read.');
  const fileName = path.basename(source);
  validateFileName(fileName);
  const chunkCount = Math.max(1, Math.ceil(data.length / FILE_CHUNK_BYTES));
  const fileSha256 = crypto.createHash('sha256').update(data).digest('hex');

  const results = await Promise.all(recipients.map(async (recipient) => {
    const transferId = crypto.randomBytes(16).toString('base64url');
    try {
      for (let start = 0; start < chunkCount; start += 32) {
        const envelopes: ChatEnvelope[] = [];
        for (let chunkIndex = start; chunkIndex < Math.min(start + 32, chunkCount); chunkIndex++) {
          const chunk = data.subarray(chunkIndex * FILE_CHUNK_BYTES, (chunkIndex + 1) * FILE_CHUNK_BYTES);
          envelopes.push(await createFileChunkEnvelope(
            roster,
            identity.publicIdentity,
            recipient,
            {
              transfer_id: transferId,
              file_name: fileName,
              file_size: data.length,
              chunk_count: chunkCount,
              chunk_index: chunkIndex,
              file_sha256: fileSha256,
              chunk,
            },
            identity.sign,
          ));
        }
        await sendBatchUntilOnline(roster.relay_url, envelopes);
      }
      return {
        fingerprint: recipient.fingerprint,
        ok: true,
        transfer_id: transferId,
        file_name: fileName,
        file_size: data.length,
        chunks: chunkCount,
        delivery: 'chunks-relayed',
      };
    } catch (error) {
      return {
        fingerprint: recipient.fingerprint,
        ok: false,
        transfer_id: transferId,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }));
  const ok = results.every((result) => result.ok);
  console.log(JSON.stringify({ ok, recipients: results }));
  if (!ok) process.exitCode = 1;
}

async function sendUntilOnline(endpoint: string, envelope: ChatEnvelope): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (true) {
    try {
      await sendEnvelope(endpoint, envelope);
      return;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('RECIPIENT_OFFLINE') || Date.now() >= deadline) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

async function sendBatchUntilOnline(endpoint: string, envelopes: ChatEnvelope[]): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (true) {
    try {
      await sendEnvelopes(endpoint, envelopes);
      return;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('RECIPIENT_OFFLINE') || Date.now() >= deadline) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

interface IncomingFileManifest {
  room_id: string;
  transfer_id: string;
  file_name: string;
  file_size: number;
  chunk_count: number;
  file_sha256: string;
  sender_fingerprint: string;
}

function validateIncomingManifest(manifest: IncomingFileManifest): void {
  validateFileName(manifest.file_name);
  if (!Number.isSafeInteger(manifest.file_size) || manifest.file_size < 0 ||
      manifest.file_size > MAX_FILE_BYTES ||
      manifest.chunk_count !== Math.max(1, Math.ceil(manifest.file_size / FILE_CHUNK_BYTES)) ||
      !/^[a-f0-9]{64}$/.test(manifest.file_sha256) ||
      !/^[A-Za-z0-9_-]{43}$/.test(manifest.sender_fingerprint)) {
    throw new Error('Staged file manifest is invalid.');
  }
}

function incomingPath(roomId: string, transferId: string): string {
  if (!/^[A-Za-z0-9_-]{20,30}$/.test(roomId) || !/^[A-Za-z0-9_-]{20,40}$/.test(transferId)) {
    throw new Error('Invalid room or transfer ID.');
  }
  return path.join(dataDirectory(), 'incoming', roomId, transferId);
}

function replayPath(roomId: string): string {
  if (!/^[A-Za-z0-9_-]{20,30}$/.test(roomId)) throw new Error('Invalid room ID.');
  return path.join(dataDirectory(), 'replay', `${roomId}.json`);
}

async function loadReplayIds(roomId: string): Promise<string[]> {
  try {
    const ids = JSON.parse(await readFile(replayPath(roomId), 'utf8')) as unknown;
    if (!Array.isArray(ids) || !ids.every(
      (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{20,100}$/.test(id),
    )) throw new Error('Replay cache is invalid; refusing to accept messages.');
    return ids.slice(-10_000);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function saveReplayIds(roomId: string, ids: string[]): Promise<void> {
  const file = replayPath(roomId);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(ids.slice(-10_000))}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporary, file);
  } catch (error) {
    const { unlink } = await import('node:fs/promises');
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

async function stageFileChunk(
  chunk: ReceivedFileChunk,
  envelope: ChatEnvelope,
): Promise<{ total_chunks: number; received_chunks: number }> {
  const directory = incomingPath(chunk.room_id, chunk.transfer_id);
  await mkdir(path.dirname(directory), { recursive: true, mode: 0o700 });
  const manifest: IncomingFileManifest = {
    room_id: chunk.room_id,
    transfer_id: chunk.transfer_id,
    file_name: chunk.file_name,
    file_size: chunk.file_size,
    chunk_count: chunk.chunk_count,
    file_sha256: chunk.file_sha256,
    sender_fingerprint: chunk.from.fingerprint,
  };
  const manifestPath = path.join(directory, 'manifest.json');
  let newTransfer = false;
  try {
    await stat(manifestPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    newTransfer = true;
  }
  if (newTransfer) {
    const roomIncoming = path.dirname(directory);
    const entries = await readdir(roomIncoming, { withFileTypes: true });
    let activeTransfers = 0;
    let stagedBytes = 0;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const existing = JSON.parse(await readFile(path.join(roomIncoming, entry.name, 'manifest.json'), 'utf8')) as IncomingFileManifest;
        validateIncomingManifest(existing);
        activeTransfers++;
        stagedBytes += existing.file_size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    if (activeTransfers >= 5 || stagedBytes + chunk.file_size > 50 * 1024 * 1024) {
      throw new Error('Incoming file staging quota exceeded.');
    }
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const existing = JSON.parse(await readFile(manifestPath, 'utf8')) as IncomingFileManifest;
    if (JSON.stringify(existing) !== JSON.stringify(manifest)) {
      throw new Error('File chunks do not agree on transfer metadata.');
    }
  }
  const chunkPath = path.join(directory, `${String(chunk.chunk_index).padStart(6, '0')}.json`);
  const encoded = `${JSON.stringify(envelope)}\n`;
  try {
    await writeFile(chunkPath, encoded, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (await readFile(chunkPath, 'utf8') !== encoded) {
      throw new Error('Conflicting file chunk already exists.');
    }
  }
  const entries = await readdir(directory, { withFileTypes: true });
  const receivedIndexes = new Set<number>();
  for (const entry of entries) {
    const match = /^(\d{6})\.json$/.exec(entry.name);
    if (entry.isFile() && match) {
      const index = Number(match[1]);
      if (index < chunk.chunk_count) receivedIndexes.add(index);
    }
  }
  return { total_chunks: chunk.chunk_count, received_chunks: receivedIndexes.size };
}

async function downloadFile(args: string[]): Promise<void> {
  const options = flags(args);
  const roomId = required(options, '--room-id');
  const transferId = required(options, '--transfer-id');
  const directory = path.resolve(required(options, '--directory'));
  const stagedDirectory = incomingPath(roomId, transferId);
  const manifest = JSON.parse(
    await readFile(path.join(stagedDirectory, 'manifest.json'), 'utf8'),
  ) as IncomingFileManifest;
  if (manifest.room_id !== roomId || manifest.transfer_id !== transferId) {
    throw new Error('Staged file manifest is invalid.');
  }
  validateIncomingManifest(manifest);
  const identity = await openLocalIdentity();
  const roster = await readFreshRoom(roomId, identity);
  if (!roster.members.some((member) => member.fingerprint === manifest.sender_fingerprint)) {
    throw new Error('File sender is not approved by the current room roster.');
  }
  const receiver = new MessageReceiver(identity.publicIdentity, identity.open);
  const chunks: Buffer[] = [];
  let senderFingerprint = '';
  for (let index = 0; index < manifest.chunk_count; index++) {
    const file = path.join(stagedDirectory, `${String(index).padStart(6, '0')}.json`);
    const envelope = JSON.parse(await readFile(file, 'utf8')) as ChatEnvelope;
    const received = await receiver.receive(roster, envelope);
    if (received.type !== 'file.chunk' || received.transfer_id !== transferId ||
        received.chunk_index !== index || received.file_name !== manifest.file_name ||
        received.file_size !== manifest.file_size || received.chunk_count !== manifest.chunk_count ||
        received.file_sha256 !== manifest.file_sha256) {
      throw new Error('Received file chunks do not match the staged manifest.');
    }
    if (senderFingerprint && senderFingerprint !== received.from.fingerprint) {
      throw new Error('File chunks came from multiple senders.');
    }
    senderFingerprint = received.from.fingerprint;
    chunks.push(received.chunk);
  }
  const data = Buffer.concat(chunks);
  if (data.length !== manifest.file_size ||
      crypto.createHash('sha256').update(data).digest('hex') !== manifest.file_sha256) {
    throw new Error('Downloaded file failed its size or SHA-256 integrity check.');
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const destination = path.join(directory, manifest.file_name);
  const handle = await open(destination, 'wx', 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } catch (error) {
    await handle.close();
    const { unlink } = await import('node:fs/promises');
    await unlink(destination).catch(() => undefined);
    throw error;
  }
  await handle.close();
  await rm(stagedDirectory, { recursive: true });
  console.log(JSON.stringify({ ok: true, downloaded_to: destination, bytes: data.length }));
}

async function discardFile(args: string[]): Promise<void> {
  const options = flags(args);
  const target = incomingPath(required(options, '--room-id'), required(options, '--transfer-id'));
  await rm(target, { recursive: true });
  console.log(JSON.stringify({ ok: true, discarded: true }));
}

async function sendAcknowledgement(
  roster: RoomRoster,
  identity: { publicIdentity: PublicIdentity; sign(data: Buffer): Buffer },
  recipient: PublicIdentity,
  ackType: AcknowledgementType,
  ackId: string,
): Promise<void> {
  try {
    const envelope = await createAcknowledgementEnvelope(
      roster,
      identity.publicIdentity,
      recipient,
      ackType,
      ackId,
      identity.sign,
    );
    await sendUntilOnline(roster.relay_url, envelope);
    console.log(JSON.stringify({
      ok: true,
      event: 'acknowledgement-relayed',
      ack_type: ackType,
      ack_id: ackId,
      recipient: recipient.fingerprint,
    }));
  } catch (error) {
    console.error(JSON.stringify({
      ok: false,
      event: 'acknowledgement-not-relayed',
      ack_type: ackType,
      ack_id: ackId,
      recipient: recipient.fingerprint,
      error: error instanceof Error ? error.message : String(error),
    }));
  }
}

async function listenChat(args: string[]): Promise<void> {
  const options = flags(args);
  const roomId = required(options, '--room-id');
  const identity = await openLocalIdentity();
  let roster = await readFreshRoom(roomId, identity);
  const receiver = new MessageReceiver(
    identity.publicIdentity,
    identity.open,
    await loadReplayIds(roster.room_id),
  );
  console.log(JSON.stringify({
    ok: true,
    event: 'listener-ready',
    room_id: roomId,
    roster_revision: roster.revision,
  }));
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await listenRelay(roster.relay_url, {
      identity: identity.publicIdentity,
      sign: identity.sign,
    }, roomId, async (envelope) => {
      try {
        const message = await receiver.receive(roster, envelope);
        if (message.type === 'chat.text') {
          await saveReplayIds(roster.room_id, receiver.replayIds());
          console.log(JSON.stringify({ ok: true, event: 'message', message }));
          await sendAcknowledgement(roster, identity, message.from, 'chat.received', message.msg_id);
        } else if (message.type === 'delivery.ack') {
          await saveReplayIds(roster.room_id, receiver.replayIds());
          console.log(JSON.stringify({
            ok: true,
            event: 'delivery-acknowledgement',
            ack_type: message.ack_type,
            ack_id: message.ack_id,
            from: message.from.fingerprint,
          }));
        } else {
          const progress = await stageFileChunk(message, envelope);
          await saveReplayIds(roster.room_id, receiver.replayIds());
          console.log(JSON.stringify({
            ok: true,
            event: 'file-chunk-received',
            transfer_id: message.transfer_id,
            file_name: message.file_name,
            received_chunks: progress.received_chunks,
            total_chunks: progress.total_chunks,
          }));
          if (progress.received_chunks === progress.total_chunks) {
            await sendAcknowledgement(roster, identity, message.from, 'file.staged', message.transfer_id);
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(JSON.stringify({ ok: false, event: 'rejected-message', error: message }));
      }
    }, controller.signal, (error) => {
      if (error === null) {
        console.error(JSON.stringify({ ok: true, event: 'relay-recovered' }));
        return;
      }
      const code = error instanceof Error ? error.message : 'NETWORK_ERROR';
      console.error(JSON.stringify({ ok: false, event: 'relay-retrying', error: code }));
    }, async () => {
      roster = await readFreshRoom(roomId, identity);
    });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

async function startRelay(args: string[]): Promise<void> {
  const options = flags(args);
  const host = options.get('--host') ?? '127.0.0.1';
  const port = Number(options.get('--port') ?? '8787');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Port must be 0-65535.');
  const certPath = options.get('--tls-cert');
  const keyPath = options.get('--tls-key');
  if (!!certPath !== !!keyPath) throw new Error('Provide both --tls-cert and --tls-key.');
  const loopback = ['localhost', '127.0.0.1', '::1'].includes(host);
  if (!loopback && !certPath) throw new Error('Non-loopback relay binds require TLS certificate and key files.');
  const relayOptions = {
    rosterDirectory: path.join(dataDirectory(), 'relay', 'rooms'),
  };
  const server = certPath && keyPath
    ? createSecureRelayServer({
        cert: await readFile(certPath),
        key: await readFile(keyPath),
      }, relayOptions)
    : createRelayServer(relayOptions);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const listeningPort = typeof address === 'object' && address ? address.port : port;
  console.log(JSON.stringify({
    ok: true,
    event: 'relay-listening',
    url: `${certPath ? 'https' : 'http'}://${host}:${listeningPort}`,
    online_only: true,
  }));
  const shutdown = () => {
    server.close();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

async function startWitness(args: string[]): Promise<void> {
  const options = flags(args);
  const host = options.get('--host') ?? '127.0.0.1';
  const port = Number(options.get('--port') ?? '8788');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Port must be 0-65535.');
  const certPath = options.get('--tls-cert');
  const keyPath = options.get('--tls-key');
  if (!!certPath !== !!keyPath) throw new Error('Provide both --tls-cert and --tls-key.');
  const loopback = ['localhost', '127.0.0.1', '::1'].includes(host);
  if (!loopback && !certPath) throw new Error('Non-loopback witness binds require TLS certificate and key files.');
  const witnessOptions = {
    checkpointDirectory: path.join(dataDirectory(), 'witness', 'checkpoints'),
  };
  const server = certPath && keyPath
    ? createSecureWitnessServer({
        cert: await readFile(certPath),
        key: await readFile(keyPath),
      }, witnessOptions)
    : createWitnessServer(witnessOptions);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const listeningPort = typeof address === 'object' && address ? address.port : port;
  console.log(JSON.stringify({
    ok: true,
    event: 'witness-listening',
    url: `${certPath ? 'https' : 'http'}://${host}:${listeningPort}`,
    durable: true,
  }));
  const shutdown = () => {
    server.close();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

async function main(): Promise<void> {
  const [command, subcommand, ...args] = process.argv.slice(2);
  if (command === 'identity' && subcommand === 'create') {
    const nameIndex = args.indexOf('--name');
    const name = nameIndex >= 0 ? args[nameIndex + 1] : undefined;
    if (!name) throw new Error('Usage: a2a identity create --name <agent-name>');
    await saveNewIdentity(name);
    return;
  }
  if (command === 'identity' && subcommand === 'show') {
    await showIdentity();
    return;
  }
  if (command === 'room' && subcommand === 'create') {
    await createLocalRoom(args);
    return;
  }
  if (command === 'room' && subcommand === 'approve') {
    await approveLocalMember(args);
    return;
  }
  if (command === 'room' && subcommand === 'invite') {
    await createInvitation(args);
    return;
  }
  if (command === 'room' && subcommand === 'join') {
    await joinRoom(args);
    return;
  }
  if (command === 'room' && subcommand === 'publish') {
    await publishLocalRoom(args);
    return;
  }
  if (command === 'room' && subcommand === 'revoke') {
    await revokeLocalMember(args);
    return;
  }
  if (command === 'room' && subcommand === 'show') {
    await showRoom(args);
    return;
  }
  if (command === 'room' && subcommand === 'import') {
    await importRoom(args);
    return;
  }
  if (command === 'room' && subcommand === 'export') {
    await exportRoom(args);
    return;
  }
  if (command === 'message' && subcommand === 'send') {
    await sendChat(args);
    return;
  }
  if (command === 'message' && subcommand === 'listen') {
    await listenChat(args);
    return;
  }
  if (command === 'file' && subcommand === 'send') {
    await sendFile(args);
    return;
  }
  if (command === 'file' && subcommand === 'download') {
    await downloadFile(args);
    return;
  }
  if (command === 'file' && subcommand === 'discard') {
    await discardFile(args);
    return;
  }
  if (command === 'relay' && subcommand === 'serve') {
    await startRelay(args);
    return;
  }
  if (command === 'witness' && subcommand === 'serve') {
    await startWitness(args);
    return;
  }
  if (command === '--help' || command === '-h' || !command) {
    console.log([
      'a2a — self-hosted agent communication',
      '',
      'Commands:',
      '  a2a identity create --name <name>   Create a local encrypted signing identity',
      '  a2a identity show                   Display the public identity for sharing',
      '  a2a room create --name <n> --relay-url <url> --witness-url <url>   Create a signed local room roster',
      '  a2a room invite --room-id <id> --out <invite.json> [--expires-in-hours <1-24>]',
      '  a2a room join --file <invite.json> --owner-fingerprint <fp> --out <request.json>',
      '  a2a room approve --room-id <id> --request-file <request.json> --member-fingerprint <verified-fp>',
      '  a2a room approve --room-id <id> --identity-file <public-identity.json>',
      '  a2a room publish --room-id <id>   Publish the owner-signed roster to its relay',
      '  a2a room revoke --room-id <id> --fingerprint <fp>',
      '  a2a room show --room-id <id>',
      '  a2a room import --file <roster.json> --owner-fingerprint <fp>',
      '  a2a room export --room-id <id> [--out <file>]',
      '  a2a relay serve [--host 127.0.0.1] [--port 8787] [--tls-cert <file> --tls-key <file>]',
      '  a2a witness serve [--host 127.0.0.1] [--port 8788] [--tls-cert <file> --tls-key <file>]',
      '  a2a message listen --room-id <id>',
      '  a2a message send --room-id <id> --to <fingerprint|all> --text <message>',
      '  a2a file send --room-id <id> --to <fingerprint> --path <file>',
      '  a2a file download --room-id <id> --transfer-id <id> --directory <folder>',
      '  a2a file discard --room-id <id> --transfer-id <id>',
      '',
      'Identity and room state are stored under A2A_HOME or ~/.a2a.',
    ].join('\n'));
    return;
  }
  throw new Error(`Unknown command: ${[command, subcommand].filter(Boolean).join(' ')}`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(JSON.stringify({ ok: false, error: message }));
  process.exitCode = 1;
});
