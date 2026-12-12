import crypto from 'node:crypto';
import type { PublicIdentity } from './identity.ts';
import { sealForIdentity, verifySignature } from './identity.ts';
import type { RoomRoster } from './room.ts';
import { verifyRoom } from './room.ts';
import { encodeCanonical } from './protocol.ts';

const DOMAIN = Buffer.from('a2a/2-envelope\n');
const INFO = Buffer.from('a2a/2 chat.text');
const MAX_ENVELOPE_BYTES = 16 * 1024;
const MAX_TEXT_BYTES = 8 * 1024;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const FILE_CHUNK_BYTES = 8 * 1024;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

export interface ChatEnvelope {
  version: 1;
  room_id: string;
  from: PublicIdentity;
  to: string;
  msg_id: string;
  timestamp: number;
  enc: string;
  ciphertext: string;
  signature: string;
}

export interface ReceivedChat {
  type: 'chat.text';
  room_id: string;
  from: PublicIdentity;
  msg_id: string;
  text: string;
  timestamp: number;
}

export interface ReceivedFileChunk {
  type: 'file.chunk';
  room_id: string;
  from: PublicIdentity;
  msg_id: string;
  transfer_id: string;
  file_name: string;
  file_size: number;
  chunk_count: number;
  chunk_index: number;
  file_sha256: string;
  chunk: Buffer;
  timestamp: number;
}

export interface ReceivedAcknowledgement {
  type: 'delivery.ack';
  room_id: string;
  from: PublicIdentity;
  msg_id: string;
  ack_type: 'chat.received' | 'file.staged';
  ack_id: string;
  timestamp: number;
}

export type ReceivedMessage = ReceivedChat | ReceivedFileChunk | ReceivedAcknowledgement;
export type AcknowledgementType = ReceivedAcknowledgement['ack_type'];

export type MessageSigner = (data: Buffer) => Buffer;

function metadata(envelope: Omit<ChatEnvelope, 'enc' | 'ciphertext' | 'signature'>) {
  return {
    version: envelope.version,
    room_id: envelope.room_id,
    from: envelope.from,
    to: envelope.to,
    msg_id: envelope.msg_id,
    timestamp: envelope.timestamp,
  };
}

function signedBody(envelope: ChatEnvelope) {
  const { signature: _signature, ...body } = envelope;
  return body;
}

export async function createChatEnvelope(
  roster: RoomRoster,
  sender: PublicIdentity,
  recipient: PublicIdentity,
  text: string,
  sign: MessageSigner,
): Promise<ChatEnvelope> {
  if (!text.trim() || Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
    throw new Error(`Text must contain 1-${MAX_TEXT_BYTES} UTF-8 bytes.`);
  }
  return createDataEnvelope(roster, sender, recipient, { type: 'chat.text', text }, sign);
}

export async function createFileChunkEnvelope(
  roster: RoomRoster,
  sender: PublicIdentity,
  recipient: PublicIdentity,
  file: {
    transfer_id: string;
    file_name: string;
    file_size: number;
    chunk_count: number;
    chunk_index: number;
    file_sha256: string;
    chunk: Buffer;
  },
  sign: MessageSigner,
): Promise<ChatEnvelope> {
  validateFileName(file.file_name);
  if (!/^[A-Za-z0-9_-]{20,40}$/.test(file.transfer_id) ||
      !Number.isSafeInteger(file.file_size) || file.file_size < 0 || file.file_size > MAX_FILE_BYTES ||
      file.chunk_count !== Math.max(1, Math.ceil(file.file_size / FILE_CHUNK_BYTES)) ||
      !Number.isSafeInteger(file.chunk_index) || file.chunk_index < 0 ||
      file.chunk_index >= file.chunk_count || !/^[a-f0-9]{64}$/.test(file.file_sha256)) {
    throw new Error('File chunk metadata is invalid.');
  }
  const expectedSize = file.chunk_index === file.chunk_count - 1
    ? file.file_size - file.chunk_index * FILE_CHUNK_BYTES
    : FILE_CHUNK_BYTES;
  if (file.chunk.length !== expectedSize) throw new Error('File chunk length is invalid.');
  return createDataEnvelope(roster, sender, recipient, {
    type: 'file.chunk',
    transfer_id: file.transfer_id,
    file_name: file.file_name,
    file_size: file.file_size,
    chunk_count: file.chunk_count,
    chunk_index: file.chunk_index,
    file_sha256: file.file_sha256,
    chunk_b64: file.chunk.toString('base64'),
  }, sign);
}

export async function createAcknowledgementEnvelope(
  roster: RoomRoster,
  sender: PublicIdentity,
  recipient: PublicIdentity,
  ackType: AcknowledgementType,
  ackId: string,
  sign: MessageSigner,
): Promise<ChatEnvelope> {
  if ((ackType !== 'chat.received' && ackType !== 'file.staged') ||
      !/^[A-Za-z0-9_-]{20,40}$/.test(ackId)) {
    throw new Error('Acknowledgement metadata is invalid.');
  }
  return createDataEnvelope(roster, sender, recipient, {
    type: 'delivery.ack',
    ack_type: ackType,
    ack_id: ackId,
  }, sign);
}

async function createDataEnvelope(
  roster: RoomRoster,
  sender: PublicIdentity,
  recipient: PublicIdentity,
  payload: Record<string, unknown>,
  sign: MessageSigner,
): Promise<ChatEnvelope> {
  if (!verifyRoom(roster)) throw new Error('Room roster signature is invalid.');
  if (!roster.members.some((member) => member.fingerprint === sender.fingerprint)) {
    throw new Error('Sender is not an approved room member.');
  }
  if (!roster.members.some((member) => member.fingerprint === recipient.fingerprint)) {
    throw new Error('Recipient is not an approved room member.');
  }
  const partial = {
    version: 1 as const,
    room_id: roster.room_id,
    from: sender,
    to: recipient.fingerprint,
    msg_id: crypto.randomBytes(16).toString('base64url'),
    timestamp: Date.now(),
  };
  const aad = encodeCanonical(metadata(partial));
  const encrypted = await sealForIdentity(
    recipient,
    encodeCanonical(payload),
    INFO,
    aad,
  );
  const unsigned = {
    ...partial,
    enc: encrypted.enc.toString('base64url'),
    ciphertext: encrypted.ciphertext.toString('base64url'),
  };
  const signature = sign(Buffer.concat([DOMAIN, encodeCanonical(unsigned)])).toString('base64url');
  const envelope = { ...unsigned, signature };
  if (encodeCanonical(envelope).length > MAX_ENVELOPE_BYTES) throw new Error('Message envelope is too large.');
  return envelope;
}

export class MessageReceiver {
  private readonly receivedIds = new Set<string>();
  private readonly identity: PublicIdentity;
  private readonly open: (
    enc: Buffer,
    ciphertext: Buffer,
    info: Buffer,
    aad: Buffer,
  ) => Promise<Buffer>;

  constructor(
    identity: PublicIdentity,
    open: (enc: Buffer, ciphertext: Buffer, info: Buffer, aad: Buffer) => Promise<Buffer>,
    previouslyReceived: string[] = [],
  ) {
    this.identity = identity;
    this.open = open;
    for (const msgId of previouslyReceived.slice(-10_000)) this.receivedIds.add(msgId);
  }

  replayIds(): string[] {
    return [...this.receivedIds];
  }

  async receive(roster: RoomRoster, envelope: ChatEnvelope, now = Date.now()): Promise<ReceivedMessage> {
    const expectedKeys = ['version', 'room_id', 'from', 'to', 'msg_id', 'timestamp', 'enc', 'ciphertext', 'signature'];
    if (!envelope || typeof envelope !== 'object' ||
        Object.keys(envelope).sort().join(',') !== expectedKeys.sort().join(',')) {
      throw new Error('Message envelope schema is invalid.');
    }
    if (encodeCanonical(envelope).length > MAX_ENVELOPE_BYTES) throw new Error('Message envelope is too large.');
    if (!verifyRoom(roster) || envelope.room_id !== roster.room_id) throw new Error('Unknown or invalid room roster.');
    if (envelope.to !== this.identity.fingerprint) throw new Error('Message is addressed to another identity.');
    if (typeof envelope.msg_id !== 'string' || !/^[A-Za-z0-9_-]{20,100}$/.test(envelope.msg_id) ||
        typeof envelope.enc !== 'string' || typeof envelope.ciphertext !== 'string' ||
        typeof envelope.signature !== 'string') {
      throw new Error('Message envelope schema is invalid.');
    }
    if (!roster.members.some((member) => member.fingerprint === envelope.from.fingerprint)) {
      throw new Error('Message sender is not an approved room member.');
    }
    if (!Number.isSafeInteger(envelope.timestamp) || Math.abs(now - envelope.timestamp) > MAX_CLOCK_SKEW_MS) {
      throw new Error('Message is expired or has an invalid timestamp.');
    }
    if (this.receivedIds.has(envelope.msg_id)) throw new Error('Duplicate message ID.');
    const signature = Buffer.from(envelope.signature, 'base64url');
    let signatureValid = false;
    try {
      signatureValid = verifySignature(
        envelope.from,
        Buffer.concat([DOMAIN, encodeCanonical(signedBody(envelope))]),
        signature,
      );
    } catch {
      signatureValid = false;
    }
    if (!signatureValid) {
      throw new Error('Message signature is invalid.');
    }
    const aad = encodeCanonical(metadata(envelope));
    let payload: unknown;
    try {
      payload = JSON.parse((await this.open(
        Buffer.from(envelope.enc, 'base64url'),
        Buffer.from(envelope.ciphertext, 'base64url'),
        INFO,
        aad,
      )).toString('utf8'));
    } catch {
      throw new Error('Message could not be decrypted or parsed.');
    }
    if (!payload || typeof payload !== 'object') {
      throw new Error('Message payload is invalid.');
    }
    const body = payload as Record<string, unknown>;
    let received: ReceivedMessage;
    if (body.type === 'chat.text' && typeof body.text === 'string') {
      if (Object.keys(body).sort().join(',') !== 'text,type') throw new Error('Message payload is invalid.');
      if (!body.text.trim() || Buffer.byteLength(body.text, 'utf8') > MAX_TEXT_BYTES) {
        throw new Error('Message text is empty or too large.');
      }
      received = {
        type: 'chat.text',
        room_id: envelope.room_id,
        from: envelope.from,
        msg_id: envelope.msg_id,
        text: body.text,
        timestamp: envelope.timestamp,
      };
    } else if (body.type === 'file.chunk') {
      const expectedKeys = [
        'type', 'transfer_id', 'file_name', 'file_size', 'chunk_count',
        'chunk_index', 'file_sha256', 'chunk_b64',
      ];
      if (Object.keys(body).sort().join(',') !== expectedKeys.sort().join(',') ||
          typeof body.chunk_b64 !== 'string') {
        throw new Error('File chunk payload is invalid.');
      }
      validateFileName(body.file_name as string);
      if (!/^[A-Za-z0-9_-]{20,40}$/.test(body.transfer_id as string) ||
          !Number.isSafeInteger(body.file_size) || (body.file_size as number) < 0 ||
          (body.file_size as number) > MAX_FILE_BYTES ||
          !Number.isSafeInteger(body.chunk_count) ||
          body.chunk_count !== Math.max(1, Math.ceil((body.file_size as number) / FILE_CHUNK_BYTES)) ||
          !Number.isSafeInteger(body.chunk_index) || (body.chunk_index as number) < 0 ||
          (body.chunk_index as number) >= (body.chunk_count as number) ||
          typeof body.file_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(body.file_sha256)) {
        throw new Error('File chunk metadata is invalid.');
      }
      const chunk = Buffer.from(body.chunk_b64, 'base64');
      const expectedLength = body.chunk_index === (body.chunk_count as number) - 1
        ? (body.file_size as number) - (body.chunk_index as number) * FILE_CHUNK_BYTES
        : FILE_CHUNK_BYTES;
      if (chunk.length !== expectedLength || chunk.toString('base64') !== body.chunk_b64) {
        throw new Error('File chunk data is invalid.');
      }
      received = {
        type: 'file.chunk',
        room_id: envelope.room_id,
        from: envelope.from,
        msg_id: envelope.msg_id,
        transfer_id: body.transfer_id as string,
        file_name: body.file_name as string,
        file_size: body.file_size as number,
        chunk_count: body.chunk_count as number,
        chunk_index: body.chunk_index as number,
        file_sha256: body.file_sha256,
        chunk,
        timestamp: envelope.timestamp,
      };
    } else if (body.type === 'delivery.ack') {
      if (Object.keys(body).sort().join(',') !== 'ack_id,ack_type,type' ||
          (body.ack_type !== 'chat.received' && body.ack_type !== 'file.staged') ||
          typeof body.ack_id !== 'string' || !/^[A-Za-z0-9_-]{20,40}$/.test(body.ack_id)) {
        throw new Error('Acknowledgement payload is invalid.');
      }
      received = {
        type: 'delivery.ack',
        room_id: envelope.room_id,
        from: envelope.from,
        msg_id: envelope.msg_id,
        ack_type: body.ack_type,
        ack_id: body.ack_id,
        timestamp: envelope.timestamp,
      };
    } else {
      throw new Error('Message payload is invalid.');
    }
    this.receivedIds.add(envelope.msg_id);
    if (this.receivedIds.size > 10_000) this.receivedIds.delete(this.receivedIds.values().next().value!);
    return received;
  }
}

export function validateFileName(fileName: string): void {
  if (typeof fileName !== 'string' || !fileName || fileName.length > 180 ||
      fileName === '.' || fileName === '..' ||
      /[\\/:*?"<>|\u0000-\u001f\u007f\u0080-\u009f\u202a-\u202e\u2066-\u2069]/.test(fileName) ||
      /[. ]$/.test(fileName) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(fileName) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(fileName.split('.')[0].replace(/[. ]+$/g, ''))) {
    throw new Error('File name is not safe for download.');
  }
}
