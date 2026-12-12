import crypto from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { PublicIdentity } from './identity.ts';
import { verifySignature } from './identity.ts';
import type { ChatEnvelope } from './message.ts';
import type { RoomRoster } from './room.ts';
import { verifyRoom } from './room.ts';
import { encodeCanonical } from './protocol.ts';

const POLL_DOMAIN = Buffer.from('a2a/2-relay-poll\n');
const ROSTER_READ_DOMAIN = Buffer.from('a2a/2-relay-roster-read\n');
const ROSTER_PUBLISH_DOMAIN = Buffer.from('a2a/2-relay-roster-publish\n');
const ENVELOPE_DOMAIN = Buffer.from('a2a/2-envelope\n');
const MAX_BODY_BYTES = 600 * 1024;
const MAX_ENVELOPE_BYTES = 16 * 1024;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const POLL_TIMEOUT_MS = 25_000;
const MAX_BATCH_SIZE = 32;

interface PollProof {
  identity: PublicIdentity;
  room_id: string;
  nonce: string;
  timestamp: number;
  signature: string;
}

interface PollWaiter {
  room_id: string;
  response: http.ServerResponse;
  timer: NodeJS.Timeout;
}

interface RelayOptions {
  maxRequestsPerMinute?: number;
  now?: () => number;
  rosterDirectory?: string;
}

function reply(res: http.ServerResponse, status: number, body?: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += data.length;
    if (bytes > MAX_BODY_BYTES) throw new Error('request too large');
    chunks.push(data);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid request');
  }
  return parsed as Record<string, unknown>;
}

function isIdentity(value: unknown): value is PublicIdentity {
  if (!value || typeof value !== 'object') return false;
  const identity = value as PublicIdentity;
  const keys = ['version', 'name', 'fingerprint', 'identity_pub', 'encryption_pub'];
  return Object.keys(identity).sort().join(',') === keys.sort().join(',') &&
    identity.version === 1 && typeof identity.name === 'string' &&
    typeof identity.fingerprint === 'string' && typeof identity.identity_pub === 'string' &&
    typeof identity.encryption_pub === 'string';
}

function signatureBody(envelope: ChatEnvelope): Omit<ChatEnvelope, 'signature'> {
  const { signature: _signature, ...body } = envelope;
  return body;
}

function validEnvelope(value: unknown): value is ChatEnvelope {
  try {
    if (!value || typeof value !== 'object') return false;
    const envelope = value as ChatEnvelope;
    const expectedKeys = ['version', 'room_id', 'from', 'to', 'msg_id', 'timestamp', 'enc', 'ciphertext', 'signature'];
    if (Object.keys(envelope).sort().join(',') !== expectedKeys.sort().join(',') ||
        envelope.version !== 1 || !isIdentity(envelope.from) ||
        typeof envelope.room_id !== 'string' || typeof envelope.to !== 'string' ||
        typeof envelope.msg_id !== 'string' || !Number.isSafeInteger(envelope.timestamp) ||
        typeof envelope.enc !== 'string' || typeof envelope.ciphertext !== 'string' ||
        typeof envelope.signature !== 'string') return false;
    const encoded = encodeCanonical(envelope);
    if (encoded.length > MAX_ENVELOPE_BYTES) return false;
    return verifySignature(
      envelope.from,
      Buffer.concat([ENVELOPE_DOMAIN, encodeCanonical(signatureBody(envelope))]),
      Buffer.from(envelope.signature, 'base64url'),
    );
  } catch {
    return false;
  }
}

function proofValid(proof: PollProof, now: number, domain: Buffer): boolean {
  try {
    if (!isIdentity(proof.identity) || typeof proof.nonce !== 'string' ||
        !/^[A-Za-z0-9_-]{20,100}$/.test(proof.nonce) ||
        typeof proof.room_id !== 'string' || !/^[A-Za-z0-9_-]{20,30}$/.test(proof.room_id) ||
        !Number.isSafeInteger(proof.timestamp) || typeof proof.signature !== 'string' ||
        Math.abs(now - proof.timestamp) > MAX_CLOCK_SKEW_MS) return false;
    const data = encodeCanonical({
      identity: proof.identity,
      room_id: proof.room_id,
      nonce: proof.nonce,
      timestamp: proof.timestamp,
    });
    return verifySignature(
      proof.identity,
      Buffer.concat([domain, data]),
      Buffer.from(proof.signature, 'base64url'),
    );
  } catch {
    return false;
  }
}

export function createRelayHandler(options: RelayOptions = {}): http.RequestListener {
  const now = options.now ?? Date.now;
  const rateLimit = options.maxRequestsPerMinute ?? 120;
  const rosters = new Map<string, RoomRoster>();
  const rosterLocks = new Map<string, Promise<void>>();
  const waiters = new Map<string, PollWaiter>();
  const seenNonces = new Map<string, number>();
  const requestsByFingerprint = new Map<string, number[]>();
  let rosterLoad: Promise<void> | undefined;

  async function ensureRostersLoaded(): Promise<void> {
    const directory = options.rosterDirectory;
    if (!directory) return;
    if (rosterLoad) {
      await rosterLoad;
      return;
    }
    rosterLoad = (async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const entries = await readdir(directory, { withFileTypes: true });
      const loaded = new Map<string, RoomRoster>();
      for (const entry of entries) {
        if (!entry.name.endsWith('.json')) continue;
        if (!entry.isFile()) throw new Error('Relay room registry contains an invalid entry.');
        const roomId = entry.name.slice(0, -5);
        if (!/^[A-Za-z0-9_-]{20,30}$/.test(roomId)) {
          throw new Error('Relay room registry contains an invalid file name.');
        }
        const roster = JSON.parse(
          await readFile(path.join(directory, entry.name), 'utf8'),
        ) as RoomRoster;
        if (!verifyRoom(roster) || roster.room_id !== roomId) {
          throw new Error('Relay room registry contains an invalid signed roster.');
        }
        loaded.set(roomId, roster);
      }
      for (const [roomId, roster] of loaded) rosters.set(roomId, roster);
    })();
    try {
      await rosterLoad;
    } catch (error) {
      rosterLoad = undefined;
      throw error;
    }
  }

  async function persistRoster(roster: RoomRoster): Promise<void> {
    const directory = options.rosterDirectory;
    if (!directory) return;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const destination = path.join(directory, `${roster.room_id}.json`);
    const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
    let handle;
    try {
      handle = await open(temporary, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(roster, null, 2)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      await rename(temporary, destination);
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }

  async function withRosterLock<T>(roomId: string, operation: () => Promise<T>): Promise<T> {
    const previous = rosterLocks.get(roomId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    rosterLocks.set(roomId, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (rosterLocks.get(roomId) === current) rosterLocks.delete(roomId);
    }
  }

  function consumeNonce(fingerprint: string, nonce: string, at: number): boolean {
    for (const [key, expiry] of seenNonces) if (expiry <= at) seenNonces.delete(key);
    const key = `${fingerprint}:${nonce}`;
    if (seenNonces.has(key)) return false;
    if (seenNonces.size > 100_000) return false;
    seenNonces.set(key, at + MAX_CLOCK_SKEW_MS * 2);
    return true;
  }

  function allowed(identity: string): boolean {
    const at = now();
    if (!requestsByFingerprint.has(identity) && requestsByFingerprint.size >= 50_000) {
      const oldest = requestsByFingerprint.keys().next().value;
      if (oldest) requestsByFingerprint.delete(oldest);
    }
    const previous = requestsByFingerprint.get(identity) ?? [];
    const active = previous.filter((timestamp) => at - timestamp < 60_000);
    if (active.length >= rateLimit) {
      requestsByFingerprint.set(identity, active);
      return false;
    }
    active.push(at);
    requestsByFingerprint.set(identity, active);
    return true;
  }

  function removeWaiter(fingerprint: string, waiter: PollWaiter): void {
    if (waiters.get(fingerprint) === waiter) waiters.delete(fingerprint);
    clearTimeout(waiter.timer);
  }

  return async (req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      return reply(res, 200, { ok: true });
    }
    const rosterRoute = /^\/v2\/rooms\/([A-Za-z0-9_-]{20,30})\/roster$/.exec(req.url ?? '');
    if (req.method === 'POST' && rosterRoute) {
      const roomId = rosterRoute[1]!;
      let body: Record<string, unknown>;
      try {
        body = await readJson(req);
      } catch {
        return reply(res, 400, { error: 'INVALID_REQUEST' });
      }
      const proof = body as unknown as PollProof;
      const at = now();
      const expectedProofKeys = ['identity', 'room_id', 'nonce', 'timestamp', 'signature'];
      if (Object.keys(body).sort().join(',') !== expectedProofKeys.sort().join(',') ||
          proof.room_id !== roomId || !proofValid(proof, at, ROSTER_READ_DOMAIN)) {
        return reply(res, 401, { error: 'UNAUTHORIZED' });
      }
      if (!allowed(proof.identity.fingerprint)) return reply(res, 429, { error: 'RATE_LIMITED' });
      if (!consumeNonce(proof.identity.fingerprint, proof.nonce, at)) {
        return reply(res, 401, { error: 'UNAUTHORIZED' });
      }
      try {
        await ensureRostersLoaded();
      } catch {
        return reply(res, 503, { error: 'ROSTER_STORE_UNAVAILABLE' });
      }
      const roster = rosters.get(roomId);
      if (!roster) return reply(res, 404, { error: 'ROOM_NOT_PUBLISHED' });
      if (!roster.members.some((member) => member.fingerprint === proof.identity.fingerprint)) {
        return reply(res, 403, { error: 'NOT_A_ROOM_MEMBER' });
      }
      return reply(res, 200, { ok: true, room: roster });
    }
    if ((req.method === 'PUT' && rosterRoute) ||
        (req.method === 'POST' && (req.url === '/v2/poll' || req.url === '/v2/send'))) {
      let body: Record<string, unknown>;
      try {
        body = await readJson(req);
      } catch {
        return reply(res, 400, { error: 'INVALID_REQUEST' });
      }
      if (req.method === 'PUT' && rosterRoute) {
        const roomId = rosterRoute[1]!;
        const roster = body.room as RoomRoster;
        const proof = body as unknown as PollProof;
        const expectedPublishKeys = [
          'room', 'identity', 'room_id', 'nonce', 'timestamp', 'signature',
        ];
        if (Object.keys(body).sort().join(',') !== expectedPublishKeys.sort().join(',') ||
            !verifyRoom(roster) || roster.room_id !== roomId) {
          return reply(res, 400, { error: 'INVALID_ROSTER' });
        }
        const at = now();
        if (!proofValid(proof, at, ROSTER_PUBLISH_DOMAIN) ||
            proof.room_id !== roomId || proof.identity.fingerprint !== roster.owner.fingerprint) {
          return reply(res, 401, { error: 'UNAUTHORIZED' });
        }
        if (!allowed(proof.identity.fingerprint)) return reply(res, 429, { error: 'RATE_LIMITED' });
        if (!consumeNonce(proof.identity.fingerprint, proof.nonce, at)) {
          return reply(res, 401, { error: 'UNAUTHORIZED' });
        }
        try {
          await ensureRostersLoaded();
          return await withRosterLock(roomId, async () => {
            const current = rosters.get(roomId);
            if (current) {
              if (roster.owner.fingerprint !== current.owner.fingerprint ||
                  roster.name !== current.name || roster.relay_url !== current.relay_url ||
                  roster.witness_url !== current.witness_url) {
                return reply(res, 409, { error: 'ROOM_IDENTITY_CHANGED' });
              }
              if (roster.revision < current.revision) {
                return reply(res, 409, { error: 'STALE_ROSTER' });
              }
              if (roster.revision === current.revision) {
                if (!encodeCanonical(roster).equals(encodeCanonical(current))) {
                  return reply(res, 409, { error: 'ROSTER_REVISION_CONFLICT' });
                }
                return reply(res, 200, {
                  ok: true,
                  room_id: roomId,
                  revision: roster.revision,
                });
              }
            }
            await persistRoster(roster);
            rosters.set(roomId, roster);
            for (const [fingerprint, waiter] of waiters) {
              if (waiter.room_id !== roomId) continue;
              removeWaiter(fingerprint, waiter);
              const status = roster.members.some((member) => member.fingerprint === fingerprint) ? 409 : 403;
              const error = status === 409 ? 'ROSTER_UPDATED' : 'NOT_A_ROOM_MEMBER';
              if (!waiter.response.destroyed && !waiter.response.writableEnded) {
                reply(waiter.response, status, { error });
              }
            }
            return reply(res, 200, {
              ok: true,
              room_id: roomId,
              revision: roster.revision,
            });
          });
        } catch {
          return reply(res, 503, { error: 'ROSTER_STORE_UNAVAILABLE' });
        }
      }
      if (req.method !== 'POST' || req.url !== '/v2/poll' && req.url !== '/v2/send') {
        return reply(res, 404, { error: 'NOT_FOUND' });
      }
      if (req.url === '/v2/poll') {
        const proof = body as unknown as PollProof;
        const at = now();
        const expectedProofKeys = ['identity', 'room_id', 'nonce', 'timestamp', 'signature'];
        if (Object.keys(body).sort().join(',') !== expectedProofKeys.sort().join(',') ||
            !proofValid(proof, at, POLL_DOMAIN)) return reply(res, 401, { error: 'UNAUTHORIZED' });
        if (!allowed(proof.identity.fingerprint)) return reply(res, 429, { error: 'RATE_LIMITED' });
        if (!consumeNonce(proof.identity.fingerprint, proof.nonce, at)) {
          return reply(res, 401, { error: 'UNAUTHORIZED' });
        }
        try {
          await ensureRostersLoaded();
        } catch {
          return reply(res, 503, { error: 'ROSTER_STORE_UNAVAILABLE' });
        }
        const roster = rosters.get(proof.room_id);
        if (!roster) return reply(res, 404, { error: 'ROOM_NOT_PUBLISHED' });
        if (!roster.members.some((member) => member.fingerprint === proof.identity.fingerprint)) {
          return reply(res, 403, { error: 'NOT_A_ROOM_MEMBER' });
        }
        if (waiters.has(proof.identity.fingerprint)) return reply(res, 409, { error: 'POLL_ALREADY_ACTIVE' });
        if (waiters.size >= 10_000) return reply(res, 503, { error: 'CAPACITY' });
        const waiter: PollWaiter = {
          room_id: proof.room_id,
          response: res,
          timer: setTimeout(() => {
            removeWaiter(proof.identity.fingerprint, waiter);
            if (!res.destroyed) reply(res, 204);
          }, POLL_TIMEOUT_MS),
        };
        waiters.set(proof.identity.fingerprint, waiter);
        res.on('close', () => removeWaiter(proof.identity.fingerprint, waiter));
        return;
      }
      if (Object.keys(body).length !== 1 || !Array.isArray(body.envelopes)) {
        return reply(res, 400, { error: 'INVALID_ENVELOPE_BATCH' });
      }
      const envelopes = body.envelopes;
      if (!envelopes.length || envelopes.length > MAX_BATCH_SIZE ||
          !envelopes.every(validEnvelope)) return reply(res, 400, { error: 'INVALID_ENVELOPE_BATCH' });
      const first = envelopes[0] as ChatEnvelope;
      if (!envelopes.every((value) => {
        const envelope = value as ChatEnvelope;
        return envelope.from.fingerprint === first.from.fingerprint &&
          envelope.to === first.to && envelope.room_id === first.room_id;
      })) return reply(res, 400, { error: 'MIXED_ENVELOPE_BATCH' });
      try {
        await ensureRostersLoaded();
      } catch {
        return reply(res, 503, { error: 'ROSTER_STORE_UNAVAILABLE' });
      }
      const roster = rosters.get(first.room_id);
      if (!roster) return reply(res, 404, { error: 'ROOM_NOT_PUBLISHED' });
      if (!roster.members.some((member) => member.fingerprint === first.from.fingerprint) ||
          !roster.members.some((member) => member.fingerprint === first.to)) {
        return reply(res, 403, { error: 'NOT_A_ROOM_MEMBER' });
      }
      if (!allowed(first.from.fingerprint)) return reply(res, 429, { error: 'RATE_LIMITED' });
      const waiter = waiters.get(first.to);
      if (!waiter || waiter.room_id !== first.room_id ||
          waiter.response.destroyed || waiter.response.writableEnded) {
        return reply(res, 409, { error: 'RECIPIENT_OFFLINE' });
      }
      const target = waiter.response;
      removeWaiter(first.to, waiter);
      reply(target, 200, { ok: true, envelopes });
      return reply(res, 202, { ok: true, delivery: 'relayed-to-active-poll' });
    }
    return reply(res, 404, { error: 'NOT_FOUND' });
  };
}

export function createRelayServer(options: RelayOptions = {}): http.Server {
  return http.createServer(createRelayHandler(options));
}

export function createSecureRelayServer(
  credentials: { cert: Buffer; key: Buffer },
  options: RelayOptions = {},
): https.Server {
  return https.createServer(credentials, createRelayHandler(options));
}

export async function listenRelay(
  server: http.Server | https.Server,
  port: number,
  host = '127.0.0.1',
): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  const scheme = server instanceof https.Server ? 'https' : 'http';
  return `${scheme}://${host}:${address.port}`;
}
