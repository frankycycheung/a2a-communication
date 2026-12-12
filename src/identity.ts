import crypto from 'node:crypto';
import {
  Aes128Gcm,
  CipherSuite,
  DhkemP256HkdfSha256,
  HkdfSha256,
} from '@hpke/core';

const IDENTITY_DOMAIN = Buffer.from('a2a/2-identity\n', 'utf8');
const KEY_DER_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const HPKE = new CipherSuite({
  kem: new DhkemP256HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Aes128Gcm(),
});
const KDF_N = 1 << 15;
const KDF_R = 8;
const KDF_P = 1;
const SALT_BYTES = 16;
const NONCE_BYTES = 12;

export interface PublicIdentity {
  version: 1;
  name: string;
  fingerprint: string;
  identity_pub: string;
  encryption_pub: string;
}

export interface SealedIdentity {
  version: 1;
  name: string;
  public_identity: PublicIdentity;
  salt: string;
  nonce: string;
  ciphertext: string;
  tag: string;
}

function b64url(bytes: Buffer): string {
  return bytes.toString('base64url');
}

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  if (passphrase.length < 12) {
    throw new Error('Passphrase must contain at least 12 characters.');
  }
  return crypto.scryptSync(passphrase, salt, 32, {
    N: KDF_N,
    r: KDF_R,
    p: KDF_P,
    maxmem: 64 * 1024 * 1024,
  });
}

export function publicIdentity(
  name: string,
  rawPublicKey: Buffer,
  rawEncryptionPublicKey: Buffer,
): PublicIdentity {
  if (!name.trim() || name.length > 80) throw new Error('Name must be 1-80 characters.');
  if (rawPublicKey.length !== 32) throw new Error('Ed25519 public key must be 32 bytes.');
  if (rawEncryptionPublicKey.length !== 65 || rawEncryptionPublicKey[0] !== 4) {
    throw new Error('HPKE P-256 public key must be an uncompressed 65-byte point.');
  }
  const fingerprint = crypto.createHash('sha256')
    .update(IDENTITY_DOMAIN)
    .update(rawPublicKey)
    .update(rawEncryptionPublicKey)
    .digest('base64url');
  return {
    version: 1,
    name,
    fingerprint,
    identity_pub: b64url(rawPublicKey),
    encryption_pub: b64url(rawEncryptionPublicKey),
  };
}

export async function createIdentity(name: string, passphrase: string): Promise<{
  sealed: SealedIdentity;
  publicIdentity: PublicIdentity;
}> {
  if (!name.trim() || name.length > 80) throw new Error('Name must be 1-80 characters.');
  const pair = crypto.generateKeyPairSync('ed25519');
  const privateDer = Buffer.from(pair.privateKey.export({ format: 'der', type: 'pkcs8' }));
  const publicDer = Buffer.from(pair.publicKey.export({ format: 'der', type: 'spki' }));
  const rawPublicKey = publicDer.subarray(publicDer.length - 32);
  const hpkePair = await HPKE.kem.generateKeyPair();
  const rawEncryptionPublicKey = Buffer.from(await HPKE.kem.serializePublicKey(hpkePair.publicKey));
  const encryptionPrivateJwk = await crypto.webcrypto.subtle.exportKey('jwk', hpkePair.privateKey);
  const identity = publicIdentity(name, rawPublicKey, rawEncryptionPublicKey);
  const salt = crypto.randomBytes(SALT_BYTES);
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const key = deriveKey(passphrase, salt);
  let ciphertext: Buffer;
  let tag: Buffer;
  const privatePayload = Buffer.from(JSON.stringify({
    signing_private_pkcs8: b64url(privateDer),
    encryption_private_jwk: encryptionPrivateJwk,
  }), 'utf8');
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from(`a2a/2-identity:${name}:${identity.fingerprint}`, 'utf8'));
    ciphertext = Buffer.concat([cipher.update(privatePayload), cipher.final()]);
    tag = cipher.getAuthTag();
  } finally {
    key.fill(0);
    privateDer.fill(0);
    privatePayload.fill(0);
  }

  return {
    sealed: {
      version: 1,
      name,
      public_identity: identity,
      salt: b64url(salt),
      nonce: b64url(nonce),
      ciphertext: b64url(ciphertext),
      tag: b64url(tag),
    },
    publicIdentity: identity,
  };
}

export function readPublicIdentity(sealed: SealedIdentity): PublicIdentity {
  if (sealed.version !== 1 || !sealed.public_identity || sealed.public_identity.name !== sealed.name) {
    throw new Error('Unsupported or invalid identity file.');
  }
  const rawPublicKey = Buffer.from(sealed.public_identity.identity_pub, 'base64url');
  if (rawPublicKey.length !== 32) throw new Error('Invalid identity public key.');
  const encryptionPublicKey = Buffer.from(sealed.public_identity.encryption_pub, 'base64url');
  const expected = publicIdentity(sealed.name, rawPublicKey, encryptionPublicKey);
  if (expected.fingerprint !== sealed.public_identity.fingerprint ||
      expected.identity_pub !== sealed.public_identity.identity_pub ||
      expected.encryption_pub !== sealed.public_identity.encryption_pub) {
    throw new Error('Identity fingerprint does not match its public key.');
  }
  return expected;
}

export function unlockIdentity(sealed: SealedIdentity, passphrase: string): {
  publicIdentity: PublicIdentity;
  sign(data: Buffer): Buffer;
  open(enc: Buffer, ciphertext: Buffer, info: Buffer, aad: Buffer): Promise<Buffer>;
} {
  if (sealed.version !== 1) throw new Error('Unsupported identity file version.');
  const salt = Buffer.from(sealed.salt, 'base64url');
  const nonce = Buffer.from(sealed.nonce, 'base64url');
  const ciphertext = Buffer.from(sealed.ciphertext, 'base64url');
  const tag = Buffer.from(sealed.tag, 'base64url');
  if (salt.length !== SALT_BYTES || nonce.length !== NONCE_BYTES || tag.length !== 16) {
    throw new Error('Invalid encrypted identity file.');
  }

  const key = deriveKey(passphrase, salt);
  try {
    const identity = readPublicIdentity(sealed);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(Buffer.from(`a2a/2-identity:${sealed.name}:${identity.fingerprint}`, 'utf8'));
    decipher.setAuthTag(tag);
    const privatePayload = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const secrets = JSON.parse(privatePayload.toString('utf8')) as {
      signing_private_pkcs8: string;
      encryption_private_jwk: JsonWebKey;
    };
    privatePayload.fill(0);
    const privateDer = Buffer.from(secrets.signing_private_pkcs8, 'base64url');
    const privateKey = crypto.createPrivateKey({ key: privateDer, format: 'der', type: 'pkcs8' });
    privateDer.fill(0);
    const publicKey = crypto.createPublicKey(privateKey);
    const publicDer = publicKey.export({ format: 'der', type: 'spki' });
    const rawPublicKey = publicDer.subarray(publicDer.length - 32);

    const encryptionPrivateKey = crypto.webcrypto.subtle.importKey(
      'jwk',
      secrets.encryption_private_jwk,
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveBits'],
    );
    const derivedIdentity = publicIdentity(
      sealed.name,
      Buffer.from(rawPublicKey),
      Buffer.from(sealed.public_identity.encryption_pub, 'base64url'),
    );
    if (derivedIdentity.fingerprint !== identity.fingerprint) {
      throw new Error('Encrypted private key does not match public identity.');
    }
    return {
      publicIdentity: identity,
      async open(enc: Buffer, encrypted: Buffer, info: Buffer, aad: Buffer): Promise<Buffer> {
        const key = await encryptionPrivateKey;
        const plaintext = await HPKE.open({
          recipientKey: key,
          enc,
          info,
        }, encrypted, aad);
        return Buffer.from(plaintext);
      },
      sign(data: Buffer): Buffer {
        return crypto.sign(null, data, privateKey);
      },
    };
  } catch {
    throw new Error('Could not unlock identity. Check the passphrase and identity file.');
  } finally {
    key.fill(0);
  }
}

export function verifySignature(identity: PublicIdentity, data: Buffer, signature: Buffer): boolean {
  const keys = ['version', 'name', 'fingerprint', 'identity_pub', 'encryption_pub'];
  if (!identity || Object.keys(identity).sort().join(',') !== keys.sort().join(',')) return false;
  const rawPublicKey = Buffer.from(identity.identity_pub, 'base64url');
  if (identity.version !== 1) return false;
  if (rawPublicKey.length !== 32) return false;
  const rawEncryptionPublicKey = Buffer.from(identity.encryption_pub, 'base64url');
  if (rawEncryptionPublicKey.length !== 65 || rawEncryptionPublicKey[0] !== 4 ||
      rawPublicKey.toString('base64url') !== identity.identity_pub ||
      rawEncryptionPublicKey.toString('base64url') !== identity.encryption_pub) return false;
  const expected = publicIdentity(identity.name, rawPublicKey, rawEncryptionPublicKey);
  if (expected.fingerprint !== identity.fingerprint) return false;
  const key = crypto.createPublicKey({
    key: Buffer.concat([KEY_DER_PREFIX, rawPublicKey]),
    format: 'der',
    type: 'spki',
  });
  return crypto.verify(null, data, key, signature);
}

export async function sealForIdentity(
  identity: PublicIdentity,
  plaintext: Buffer,
  info: Buffer,
  aad: Buffer,
): Promise<{ enc: Buffer; ciphertext: Buffer }> {
  const rawPublicKey = Buffer.from(identity.encryption_pub, 'base64url');
  if (rawPublicKey.length !== 65 || rawPublicKey[0] !== 4 ||
      rawPublicKey.toString('base64url') !== identity.encryption_pub ||
      !isPublicIdentityFingerprintValid(identity)) {
    throw new Error('Recipient encryption identity is invalid.');
  }
  const recipientPublicKey = await HPKE.kem.deserializePublicKey(rawPublicKey);
  const result = await HPKE.seal({ recipientPublicKey, info }, plaintext, aad);
  return { enc: Buffer.from(result.enc), ciphertext: Buffer.from(result.ct) };
}

function isPublicIdentityFingerprintValid(identity: PublicIdentity): boolean {
  const signingPublicKey = Buffer.from(identity.identity_pub, 'base64url');
  const encryptionPublicKey = Buffer.from(identity.encryption_pub, 'base64url');
  if (signingPublicKey.length !== 32 || encryptionPublicKey.length !== 65 ||
      signingPublicKey.toString('base64url') !== identity.identity_pub ||
      encryptionPublicKey.toString('base64url') !== identity.encryption_pub) return false;
  return publicIdentity(identity.name, signingPublicKey, encryptionPublicKey).fingerprint === identity.fingerprint;
}
