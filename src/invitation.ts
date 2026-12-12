import crypto from 'node:crypto';
import type { PublicIdentity } from './identity.ts';
import { verifySignature } from './identity.ts';
import type { RoomRoster, RoomSigner } from './room.ts';
import { isValidPublicIdentity, validateRelayUrl, validateWitnessUrl, verifyRoom } from './room.ts';
import { encodeCanonical } from './protocol.ts';

const INVITATION_DOMAIN = Buffer.from('a2a/3-room-invitation\n');
const REQUEST_DOMAIN = Buffer.from('a2a/3-room-join-request\n');
const MAX_INVITATION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

export interface RoomInvitation {
  version: 2;
  invitation_id: string;
  room_id: string;
  room_name: string;
  relay_url: string;
  witness_url: string;
  owner: PublicIdentity;
  issued_at: number;
  expires_at: number;
  signature: string;
}

export interface RoomJoinRequest {
  version: 2;
  invitation: RoomInvitation;
  identity: PublicIdentity;
  created_at: number;
  signature: string;
}

function withoutSignature<T extends { signature: string }>(value: T): Omit<T, 'signature'> {
  const { signature: _signature, ...body } = value;
  return body;
}

export function createRoomInvitation(
  roster: RoomRoster,
  owner: PublicIdentity,
  sign: RoomSigner,
  expiresInHours: number,
  now = Date.now(),
): RoomInvitation {
  if (!verifyRoom(roster) || roster.owner.fingerprint !== owner.fingerprint ||
      roster.owner.name !== owner.name) {
    throw new Error('Only the room owner can create an invitation for a valid roster.');
  }
  if (!Number.isSafeInteger(expiresInHours) || expiresInHours < 1 || expiresInHours > 24) {
    throw new Error('Invitation lifetime must be 1-24 hours.');
  }
  if (!Number.isSafeInteger(now) || now < 0 ||
      now > Number.MAX_SAFE_INTEGER - expiresInHours * 60 * 60 * 1000) {
    throw new Error('Invitation issue time is invalid.');
  }
  const body = {
    version: 2 as const,
    invitation_id: crypto.randomBytes(16).toString('base64url'),
    room_id: roster.room_id,
    room_name: roster.name,
    relay_url: roster.relay_url,
    witness_url: roster.witness_url,
    owner,
    issued_at: now,
    expires_at: now + expiresInHours * 60 * 60 * 1000,
  };
  const signature = sign(Buffer.concat([INVITATION_DOMAIN, encodeCanonical(body)]))
    .toString('base64url');
  return { ...body, signature };
}

export function verifyRoomInvitation(value: unknown, now = Date.now()): value is RoomInvitation {
  try {
    if (!value || typeof value !== 'object') return false;
    const invitation = value as RoomInvitation;
    const keys = [
      'version', 'invitation_id', 'room_id', 'room_name', 'relay_url', 'witness_url',
      'owner', 'issued_at', 'expires_at', 'signature',
    ];
    if (Object.keys(invitation).sort().join(',') !== keys.sort().join(',') ||
        invitation.version !== 2 ||
        !/^[A-Za-z0-9_-]{20,30}$/.test(invitation.invitation_id) ||
        !/^[A-Za-z0-9_-]{20,30}$/.test(invitation.room_id) ||
        typeof invitation.room_name !== 'string' ||
        !invitation.room_name.trim() || invitation.room_name.length > 80 ||
        !isValidPublicIdentity(invitation.owner) ||
        !Number.isSafeInteger(invitation.issued_at) ||
        invitation.issued_at < 0 ||
        !Number.isSafeInteger(invitation.expires_at) ||
        invitation.issued_at > now + MAX_CLOCK_SKEW_MS ||
        invitation.expires_at <= now ||
        invitation.expires_at <= invitation.issued_at ||
        invitation.expires_at - invitation.issued_at > MAX_INVITATION_TTL_MS ||
        typeof invitation.signature !== 'string') return false;
    validateRelayUrl(invitation.relay_url);
    validateWitnessUrl(invitation.witness_url);
    if (new URL(invitation.relay_url).origin === new URL(invitation.witness_url).origin) return false;
    const signature = Buffer.from(invitation.signature, 'base64url');
    if (signature.length !== 64 || signature.toString('base64url') !== invitation.signature) return false;
    return verifySignature(
      invitation.owner,
      Buffer.concat([INVITATION_DOMAIN, encodeCanonical(withoutSignature(invitation))]),
      signature,
    );
  } catch {
    return false;
  }
}

export function createJoinRequest(
  invitation: RoomInvitation,
  identity: PublicIdentity,
  sign: RoomSigner,
  now = Date.now(),
): RoomJoinRequest {
  if (!verifyRoomInvitation(invitation, now)) throw new Error('Invitation is invalid or expired.');
  if (!isValidPublicIdentity(identity)) throw new Error('Joining identity is invalid.');
  const body = {
    version: 2 as const,
    invitation,
    identity,
    created_at: now,
  };
  const signature = sign(Buffer.concat([REQUEST_DOMAIN, encodeCanonical(body)]))
    .toString('base64url');
  return { ...body, signature };
}

export function verifyJoinRequest(value: unknown, now = Date.now()): value is RoomJoinRequest {
  try {
    if (!value || typeof value !== 'object') return false;
    const request = value as RoomJoinRequest;
    const keys = ['version', 'invitation', 'identity', 'created_at', 'signature'];
    if (Object.keys(request).sort().join(',') !== keys.sort().join(',') ||
        request.version !== 2 ||
        !verifyRoomInvitation(request.invitation, now) ||
        !isValidPublicIdentity(request.identity) ||
        !Number.isSafeInteger(request.created_at) ||
        request.created_at < request.invitation.issued_at - MAX_CLOCK_SKEW_MS ||
        request.created_at > now + MAX_CLOCK_SKEW_MS ||
        request.created_at >= request.invitation.expires_at ||
        typeof request.signature !== 'string') return false;
    const signature = Buffer.from(request.signature, 'base64url');
    if (signature.length !== 64 || signature.toString('base64url') !== request.signature) return false;
    return verifySignature(
      request.identity,
      Buffer.concat([REQUEST_DOMAIN, encodeCanonical(withoutSignature(request))]),
      signature,
    );
  } catch {
    return false;
  }
}
