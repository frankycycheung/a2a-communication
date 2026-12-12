import assert from 'node:assert/strict';
import test from 'node:test';
import { createIdentity, readPublicIdentity, sealForIdentity, unlockIdentity, verifySignature } from './identity.ts';

test('identity stays encrypted and can sign and decrypt messages after unlock', async () => {
  const { sealed, publicIdentity } = await createIdentity('worker-a', 'a sufficiently long passphrase');
  assert.equal('privateKey' in sealed, false);
  assert.deepEqual(readPublicIdentity(sealed), publicIdentity);

  const unlocked = unlockIdentity(sealed, 'a sufficiently long passphrase');
  assert.deepEqual(unlocked.publicIdentity, publicIdentity);
  const message = Buffer.from('hello');
  assert.equal(verifySignature(publicIdentity, message, unlocked.sign(message)), true);
  assert.equal(verifySignature(publicIdentity, Buffer.from('changed'), unlocked.sign(message)), false);
  const info = Buffer.from('a2a/2-test');
  const aad = Buffer.from('room-bound-metadata');
  const sealedMessage = await sealForIdentity(publicIdentity, message, info, aad);
  assert.deepEqual(await unlocked.open(sealedMessage.enc, sealedMessage.ciphertext, info, aad), message);
  await assert.rejects(unlocked.open(sealedMessage.enc, sealedMessage.ciphertext, info, Buffer.from('wrong')));
});

test('wrong passphrases cannot unlock an identity', async () => {
  const { sealed } = await createIdentity('worker-a', 'a sufficiently long passphrase');
  assert.throws(() => unlockIdentity(sealed, 'a different passphrase'), /Could not unlock identity/);
});

test('rejects short passphrases and invalid public-key fingerprints', async () => {
  await assert.rejects(createIdentity('worker-a', 'short'), /at least 12 characters/);
  const { publicIdentity } = await createIdentity('worker-a', 'a sufficiently long passphrase');
  assert.equal(verifySignature({ ...publicIdentity, fingerprint: 'wrong' }, Buffer.alloc(0), Buffer.alloc(0)), false);
});

test('public identity metadata is authenticated by the private-key ciphertext', async () => {
  const { sealed } = await createIdentity('worker-a', 'a sufficiently long passphrase');
  const modified = {
    ...sealed,
    public_identity: { ...sealed.public_identity, name: 'impostor' },
  };
  assert.throws(() => unlockIdentity(modified, 'a sufficiently long passphrase'));
});
