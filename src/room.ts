import crypto from 'node:crypto';
import type { PublicIdentity } from './identity.ts';
import { publicIdentity, verifySignature } from './identity.ts';

const DOMAIN = 'a2a/3-room-roster\n';
export const MAX_ROOM_MEMBERS = 64;

export interface RoomRoster {
  version: 2;
  room_id: string;
  name: string;
  relay_url: string;
  witness_url: string;
  revision: number;
  updated_at: string;
  owner: PublicIdentity;
  members: PublicIdentity[];
  signature: string;
}

export type RoomSigner = (data: Buffer) => Buffer;

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) =>
    `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
}

function unsigned(roster: RoomRoster): Omit<RoomRoster, 'signature'> {
  const { signature: _signature, ...body } = roster;
  return body;
}

function validateServiceUrl(serviceUrl: string, label: string): void {
  let url: URL;
  try {
    url = new URL(serviceUrl);
  } catch {
    throw new Error(`${label} URL must be a valid HTTPS URL.`);
  }
  const localHttp = url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]');
  if (url.protocol !== 'https:' && !localHttp) {
    throw new Error(`${label} URL must use HTTPS (HTTP is allowed only for localhost tests).`);
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error(`${label} URL must not include credentials, paths, query parameters, or fragments.`);
  }
}

export function validateRelayUrl(relayUrl: string): void {
  validateServiceUrl(relayUrl, 'Relay');
}

export function validateWitnessUrl(witnessUrl: string): void {
  validateServiceUrl(witnessUrl, 'Witness');
}

export function createRoom(
  name: string,
  relayUrl: string,
  witnessUrl: string,
  owner: PublicIdentity,
  sign: RoomSigner,
): RoomRoster {
  if (!name.trim() || name.length > 80) throw new Error('Room name must be 1-80 characters.');
  validateRelayUrl(relayUrl);
  validateWitnessUrl(witnessUrl);
  if (new URL(relayUrl).origin === new URL(witnessUrl).origin) {
    throw new Error('Relay and witness must use separate service origins.');
  }
  const body = {
    version: 2 as const,
    room_id: crypto.randomBytes(16).toString('base64url'),
    name,
    relay_url: relayUrl,
    witness_url: witnessUrl,
    revision: 1,
    updated_at: new Date().toISOString(),
    owner,
    members: [owner],
  };
  const signature = sign(Buffer.from(DOMAIN + canonical(body), 'utf8')).toString('base64url');
  return { ...body, signature };
}

export function verifyRoom(roster: RoomRoster): boolean {
  try {
    const keys = [
      'version', 'room_id', 'name', 'relay_url', 'witness_url', 'revision',
      'updated_at', 'owner', 'members', 'signature',
    ];
    if (Object.keys(roster).sort().join(',') !== keys.sort().join(',') ||
        roster.version !== 2 || !/^[A-Za-z0-9_-]{20,30}$/.test(roster.room_id) ||
        typeof roster.name !== 'string' || !roster.name || roster.name.length > 80 ||
        !Number.isSafeInteger(roster.revision) || roster.revision < 1 ||
        !Number.isFinite(Date.parse(roster.updated_at)) || typeof roster.signature !== 'string') return false;
    validateRelayUrl(roster.relay_url);
    validateWitnessUrl(roster.witness_url);
    if (new URL(roster.relay_url).origin === new URL(roster.witness_url).origin) return false;
    if (!Array.isArray(roster.members) || roster.members.length > MAX_ROOM_MEMBERS || !roster.members.some(
      (member) => member.fingerprint === roster.owner.fingerprint,
    )) return false;
    const fingerprints = new Set<string>();
    for (const member of roster.members) {
      if (!isValidPublicIdentity(member)) return false;
      if (fingerprints.has(member.fingerprint)) return false;
      fingerprints.add(member.fingerprint);
    }
    const signature = Buffer.from(roster.signature, 'base64url');
    return verifySignature(roster.owner, Buffer.from(DOMAIN + canonical(unsigned(roster)), 'utf8'), signature);
  } catch {
    return false;
  }
}

function updateRoster(
  roster: RoomRoster,
  members: PublicIdentity[],
  sign: RoomSigner,
): RoomRoster {
  if (!verifyRoom(roster)) throw new Error('Room roster signature is invalid.');
  const body = {
    ...unsigned(roster),
    revision: roster.revision + 1,
    updated_at: new Date().toISOString(),
    members,
  };
  const signature = sign(Buffer.from(DOMAIN + canonical(body), 'utf8')).toString('base64url');
  return { ...body, signature };
}

export function approveMember(
  roster: RoomRoster,
  identity: PublicIdentity,
  sign: RoomSigner,
): RoomRoster {
  if (!isValidPublicIdentity(identity)) throw new Error('Member identity is invalid.');
  if (roster.members.some((member) => member.fingerprint === identity.fingerprint)) {
    throw new Error('Member is already approved.');
  }
  if (roster.members.length >= MAX_ROOM_MEMBERS) throw new Error('Room member limit reached.');
  return updateRoster(roster, [...roster.members, identity], sign);
}

export function revokeMember(
  roster: RoomRoster,
  fingerprint: string,
  sign: RoomSigner,
): RoomRoster {
  if (fingerprint === roster.owner.fingerprint) throw new Error('The room owner cannot be removed.');
  const members = roster.members.filter((member) => member.fingerprint !== fingerprint);
  if (members.length === roster.members.length) throw new Error('Member fingerprint was not found.');
  return updateRoster(roster, members, sign);
}

export function isValidPublicIdentity(identity: PublicIdentity): boolean {
  try {
    const keys = ['version', 'name', 'fingerprint', 'identity_pub', 'encryption_pub'];
    if (Object.keys(identity).sort().join(',') !== keys.sort().join(',')) return false;
    const raw = Buffer.from(identity.identity_pub, 'base64url');
    const encryption = Buffer.from(identity.encryption_pub, 'base64url');
    if (raw.length !== 32 || encryption.length !== 65 || encryption[0] !== 4 ||
        raw.toString('base64url') !== identity.identity_pub ||
        encryption.toString('base64url') !== identity.encryption_pub ||
        identity.version !== 1 || typeof identity.name !== 'string' ||
        !identity.name.trim() || identity.name.length > 80) return false;
    return publicIdentity(identity.name, raw, encryption).fingerprint === identity.fingerprint;
  } catch {
    return false;
  }
}
