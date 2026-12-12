import type { PublicIdentity } from './identity.ts';

export interface PollProof {
  identity: PublicIdentity;
  room_id: string;
  nonce: string;
  timestamp: number;
  signature: string;
}
