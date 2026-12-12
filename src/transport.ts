import crypto from 'node:crypto';
import type { PublicIdentity } from './identity.ts';
import type { ChatEnvelope } from './message.ts';
import type { RoomRoster } from './room.ts';
import type { PollProof } from './transport-types.ts';
import { verifyRoom } from './room.ts';
import { encodeCanonical } from './protocol.ts';

const POLL_DOMAIN = Buffer.from('a2a/2-relay-poll\n');
const ROSTER_READ_DOMAIN = Buffer.from('a2a/2-relay-roster-read\n');
const ROSTER_PUBLISH_DOMAIN = Buffer.from('a2a/2-relay-roster-publish\n');

export interface RelayKey {
  identity: PublicIdentity;
  sign(data: Buffer): Buffer;
}

interface WitnessCheckpoint {
  version: 1;
  roster: RoomRoster;
  roster_sha256: string;
  recorded_at: string;
}

function isWitnessCheckpoint(value: unknown): value is WitnessCheckpoint {
  if (!value || typeof value !== 'object') return false;
  const checkpoint = value as WitnessCheckpoint;
  const keys = ['version', 'roster', 'roster_sha256', 'recorded_at'];
  return Object.keys(checkpoint).sort().join(',') === keys.sort().join(',') &&
    checkpoint.version === 1 && verifyRoom(checkpoint.roster) &&
    /^[a-f0-9]{64}$/.test(checkpoint.roster_sha256) &&
    checkpoint.roster_sha256 === crypto.createHash('sha256')
      .update(encodeCanonical(checkpoint.roster)).digest('hex') &&
    Number.isFinite(Date.parse(checkpoint.recorded_at));
}

export class RelayError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(
    message: string,
    status: number,
    code: string,
  ) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function relayRequest(
  endpoint: string,
  method: 'GET' | 'POST' | 'PUT',
  route: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<Response> {
  let url: URL;
  try {
    url = new URL(route, endpoint);
  } catch {
    throw new Error('Invalid relay URL.');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('Service connections must use HTTPS except for localhost testing.');
  }
  return fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(35_000)]) : AbortSignal.timeout(35_000),
  });
}

async function parseResponse(response: Response): Promise<Record<string, unknown>> {
  if (response.status === 204) return {};
  const result = await response.json() as Record<string, unknown>;
  if (!response.ok) {
    throw new RelayError(
      typeof result.error === 'string' ? result.error : 'Relay request failed',
      response.status,
      typeof result.error === 'string' ? result.error : 'RELAY_ERROR',
    );
  }
  return result;
}

export async function pollOnce(
  endpoint: string,
  key: RelayKey,
  roomId: string,
  signal?: AbortSignal,
): Promise<ChatEnvelope[]> {
  const proof: Omit<PollProof, 'signature'> = {
    identity: key.identity,
    room_id: roomId,
    nonce: crypto.randomBytes(24).toString('base64url'),
    timestamp: Date.now(),
  };
  const signature = key.sign(Buffer.concat([POLL_DOMAIN, encodeCanonical(proof)]));
  const response = await relayRequest(endpoint, 'POST', '/v2/poll', {
    ...proof,
    signature: signature.toString('base64url'),
  }, signal);
  const body = await parseResponse(response);
  if (!Array.isArray(body.envelopes)) return [];
  return body.envelopes as ChatEnvelope[];
}

export async function publishRoomRoster(
  endpoint: string,
  room: RoomRoster,
  key: RelayKey,
): Promise<void> {
  if (!verifyRoom(room)) throw new Error('Cannot publish an invalid room roster.');
  if (room.owner.fingerprint !== key.identity.fingerprint) {
    throw new Error('Only the room owner can publish its signed roster.');
  }
  const proof: Omit<PollProof, 'signature'> = {
    identity: key.identity,
    room_id: room.room_id,
    nonce: crypto.randomBytes(24).toString('base64url'),
    timestamp: Date.now(),
  };
  const signature = key.sign(Buffer.concat([ROSTER_PUBLISH_DOMAIN, encodeCanonical(proof)]));
  const route = `/v2/rooms/${encodeURIComponent(room.room_id)}/roster`;
  await parseResponse(await relayRequest(endpoint, 'PUT', route, {
    room,
    ...proof,
    signature: signature.toString('base64url'),
  }));
}

export async function fetchRoomRoster(
  endpoint: string,
  roomId: string,
  key: RelayKey,
): Promise<RoomRoster> {
  if (!/^[A-Za-z0-9_-]{20,30}$/.test(roomId)) throw new Error('Invalid room ID.');
  const proof: Omit<PollProof, 'signature'> = {
    identity: key.identity,
    room_id: roomId,
    nonce: crypto.randomBytes(24).toString('base64url'),
    timestamp: Date.now(),
  };
  const signature = key.sign(Buffer.concat([ROSTER_READ_DOMAIN, encodeCanonical(proof)]));
  const route = `/v2/rooms/${encodeURIComponent(roomId)}/roster`;
  const body = await parseResponse(await relayRequest(endpoint, 'POST', route, {
    ...proof,
    signature: signature.toString('base64url'),
  }));
  const room = body.room as RoomRoster;
  if (!verifyRoom(room) || room.room_id !== roomId) {
    throw new Error('Relay returned an invalid signed room roster.');
  }
  return room;
}

export async function publishRosterCheckpoint(
  endpoint: string,
  room: RoomRoster,
): Promise<void> {
  if (!verifyRoom(room)) throw new Error('Cannot publish an invalid roster checkpoint.');
  const route = `/v1/rooms/${encodeURIComponent(room.room_id)}/checkpoint`;
  await parseResponse(await relayRequest(endpoint, 'PUT', route, { room }));
}

export async function fetchRosterCheckpoint(
  endpoint: string,
  roomId: string,
): Promise<RoomRoster> {
  if (!/^[A-Za-z0-9_-]{20,30}$/.test(roomId)) throw new Error('Invalid room ID.');
  const route = `/v1/rooms/${encodeURIComponent(roomId)}/checkpoint`;
  const body = await parseResponse(await relayRequest(endpoint, 'GET', route));
  const checkpoint = body.checkpoint;
  if (!isWitnessCheckpoint(checkpoint) || checkpoint.roster.room_id !== roomId) {
    throw new Error('Witness returned an invalid signed roster checkpoint.');
  }
  return checkpoint.roster;
}

export async function sendEnvelope(endpoint: string, envelope: ChatEnvelope): Promise<void> {
  await sendEnvelopes(endpoint, [envelope]);
}

export async function sendEnvelopes(endpoint: string, envelopes: ChatEnvelope[]): Promise<void> {
  if (!envelopes.length || envelopes.length > 32) throw new Error('Relay batches must contain 1-32 envelopes.');
  await parseResponse(await relayRequest(endpoint, 'POST', '/v2/send', { envelopes }));
}

export async function listen(
  endpoint: string,
  key: RelayKey,
  roomId: string,
  onEnvelope: (envelope: ChatEnvelope) => Promise<void>,
  signal: AbortSignal,
  onRetry: (error: unknown) => void = () => undefined,
  beforePoll: () => Promise<void> = async () => undefined,
): Promise<void> {
  let lastError = '';
  let retryMs = 1000;
  while (!signal.aborted) {
    try {
      await beforePoll();
      const envelopes = await pollOnce(endpoint, key, roomId, signal);
      if (lastError) onRetry(null);
      lastError = '';
      retryMs = 1000;
      for (const envelope of envelopes) {
        if (signal.aborted) return;
        await onEnvelope(envelope);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof RelayError && error.code === 'ROSTER_UPDATED') {
        lastError = '';
        retryMs = 1000;
        continue;
      }
      if (error instanceof RelayError && error.status < 500 && error.status !== 429) throw error;
      const code = error instanceof RelayError ? error.code : 'NETWORK_ERROR';
      if (code !== lastError) onRetry(error);
      lastError = code;
      await new Promise((resolve) => setTimeout(resolve, retryMs));
      retryMs = Math.min(30_000, retryMs * 2);
    }
  }
}
