import crypto from 'node:crypto';
import { link, mkdir, open, readFile, readdir, unlink } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { RoomRoster } from './room.ts';
import { verifyRoom } from './room.ts';
import { encodeCanonical } from './protocol.ts';

const MAX_BODY_BYTES = 600 * 1024;
const MAX_CHECKPOINT_BYTES = 64 * 1024;

interface WitnessOptions {
  checkpointDirectory?: string;
}

interface RosterCheckpoint {
  version: 1;
  roster: RoomRoster;
  roster_sha256: string;
  recorded_at: string;
}

function createCheckpoint(roster: RoomRoster): RosterCheckpoint {
  return {
    version: 1,
    roster,
    roster_sha256: crypto.createHash('sha256').update(encodeCanonical(roster)).digest('hex'),
    recorded_at: new Date().toISOString(),
  };
}

function verifyCheckpoint(value: unknown): value is RosterCheckpoint {
  if (!value || typeof value !== 'object') return false;
  const checkpoint = value as RosterCheckpoint;
  const keys = ['version', 'roster', 'roster_sha256', 'recorded_at'];
  return Object.keys(checkpoint).sort().join(',') === keys.sort().join(',') &&
    checkpoint.version === 1 && verifyRoom(checkpoint.roster) &&
    /^[a-f0-9]{64}$/.test(checkpoint.roster_sha256) &&
    checkpoint.roster_sha256 === crypto.createHash('sha256')
      .update(encodeCanonical(checkpoint.roster)).digest('hex') &&
    Number.isFinite(Date.parse(checkpoint.recorded_at));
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

export function createWitnessHandler(options: WitnessOptions = {}): http.RequestListener {
  const checkpoints = new Map<string, RosterCheckpoint>();
  const locks = new Map<string, Promise<void>>();
  let loadPromise: Promise<void> | undefined;

  async function ensureLoaded(): Promise<void> {
    const directory = options.checkpointDirectory;
    if (!directory) return;
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const entries = await readdir(directory, { withFileTypes: true });
      const loaded = new Map<string, RosterCheckpoint>();
      for (const entry of entries) {
        const temporary = /^([A-Za-z0-9_-]{20,30})\.([1-9]\d*)\.json\.[0-9a-f-]{36}\.tmp$/i.test(entry.name);
        if (temporary) {
          if (!entry.isFile()) throw new Error('Witness checkpoint store contains a non-file entry.');
          await unlink(path.join(directory, entry.name));
          continue;
        }
        const match = /^([A-Za-z0-9_-]{20,30})\.([1-9]\d*)\.json$/.exec(entry.name);
        if (!match) throw new Error('Witness checkpoint store contains an invalid entry.');
        if (!entry.isFile()) throw new Error('Witness checkpoint store contains a non-file entry.');
        const roomId = match[1]!;
        const revision = Number(match[2]);
        const filePath = path.join(directory, entry.name);
        const data = await readFile(filePath);
        if (data.length > MAX_CHECKPOINT_BYTES) {
          throw new Error('Witness checkpoint store contains an oversized checkpoint.');
        }
        const checkpoint = JSON.parse(data.toString('utf8')) as RosterCheckpoint;
        const roster = checkpoint.roster;
        if (!verifyCheckpoint(checkpoint) || roster.room_id !== roomId || roster.revision !== revision) {
          throw new Error('Witness checkpoint store contains an invalid signed roster.');
        }
        const previous = loaded.get(roomId);
        if (previous && (roster.owner.fingerprint !== previous.roster.owner.fingerprint ||
            roster.name !== previous.roster.name || roster.relay_url !== previous.roster.relay_url ||
            roster.witness_url !== previous.roster.witness_url)) {
          throw new Error('Witness checkpoint store contains changed room identity fields.');
        }
        if (previous && roster.revision === previous.roster.revision &&
            checkpoint.roster_sha256 !== previous.roster_sha256) {
          throw new Error('Witness checkpoint store contains conflicting revisions.');
        }
        if (!previous || roster.revision > previous.roster.revision) loaded.set(roomId, checkpoint);
      }
      for (const [roomId, checkpoint] of loaded) checkpoints.set(roomId, checkpoint);
    })();
    try {
      await loadPromise;
    } catch (error) {
      loadPromise = undefined;
      throw error;
    }
  }

  async function persistCheckpoint(checkpoint: RosterCheckpoint): Promise<void> {
    const directory = options.checkpointDirectory;
    if (!directory) return;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const roster = checkpoint.roster;
    const filename = `${roster.room_id}.${roster.revision}.json`;
    const destination = path.join(directory, filename);
    const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
    let handle;
    try {
      handle = await open(temporary, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(checkpoint, null, 2)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      await link(temporary, destination);
      await unlink(temporary);
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }

  async function withLock<T>(roomId: string, operation: () => Promise<T>): Promise<T> {
    const previous = locks.get(roomId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    locks.set(roomId, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (locks.get(roomId) === current) locks.delete(roomId);
    }
  }

  return async (req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      return reply(res, 200, { ok: true });
    }
    const route = /^\/v1\/rooms\/([A-Za-z0-9_-]{20,30})\/checkpoint$/.exec(req.url ?? '');
    if (!route) return reply(res, 404, { error: 'NOT_FOUND' });
    const roomId = route[1]!;

    try {
      await ensureLoaded();
    } catch {
      return reply(res, 503, { error: 'WITNESS_STORE_UNAVAILABLE' });
    }

    if (req.method === 'GET') {
      const checkpoint = checkpoints.get(roomId);
      return checkpoint
        ? reply(res, 200, { ok: true, checkpoint })
        : reply(res, 404, { error: 'CHECKPOINT_NOT_FOUND' });
    }
    if (req.method !== 'PUT') return reply(res, 405, { error: 'METHOD_NOT_ALLOWED' });

    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch {
      return reply(res, 400, { error: 'INVALID_REQUEST' });
    }
    if (Object.keys(body).join(',') !== 'room') return reply(res, 400, { error: 'INVALID_REQUEST' });
    const roster = body.room as RoomRoster;
    const checkpoint = verifyRoom(roster) ? createCheckpoint(roster) : undefined;
    if (!verifyRoom(roster) || roster.room_id !== roomId ||
        !checkpoint || Buffer.byteLength(JSON.stringify(checkpoint), 'utf8') > MAX_CHECKPOINT_BYTES) {
      return reply(res, 400, { error: 'INVALID_CHECKPOINT' });
    }

    return withLock(roomId, async () => {
      try {
        await ensureLoaded();
      } catch {
        return reply(res, 503, { error: 'WITNESS_STORE_UNAVAILABLE' });
      }
      const current = checkpoints.get(roomId);
      if (current) {
        if (roster.owner.fingerprint !== current.roster.owner.fingerprint ||
            roster.name !== current.roster.name || roster.relay_url !== current.roster.relay_url ||
            roster.witness_url !== current.roster.witness_url) {
          return reply(res, 409, { error: 'ROOM_IDENTITY_CHANGED' });
        }
        if (roster.revision < current.roster.revision) {
          return reply(res, 409, { error: 'STALE_CHECKPOINT' });
        }
        if (roster.revision === current.roster.revision) {
          return checkpoint.roster_sha256 === current.roster_sha256
            ? reply(res, 200, {
                ok: true,
                room_id: roomId,
                revision: roster.revision,
                roster_sha256: checkpoint.roster_sha256,
              })
            : reply(res, 409, { error: 'CHECKPOINT_REVISION_CONFLICT' });
        }
      }
      try {
        await persistCheckpoint(checkpoint);
      } catch {
        return reply(res, 503, { error: 'WITNESS_STORE_UNAVAILABLE' });
      }
      checkpoints.set(roomId, checkpoint);
      return reply(res, 200, {
        ok: true,
        room_id: roomId,
        revision: roster.revision,
        roster_sha256: checkpoint.roster_sha256,
      });
    });
  };
}

export function createWitnessServer(options: WitnessOptions = {}): http.Server {
  return http.createServer(createWitnessHandler(options));
}

export function createSecureWitnessServer(
  credentials: { cert: Buffer; key: Buffer },
  options: WitnessOptions = {},
): https.Server {
  return https.createServer(credentials, createWitnessHandler(options));
}

export async function listenWitness(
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
