import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRelayServer, createSecureRelayServer, listenRelay } from './relay.ts';

const cli = path.resolve('src/cli.ts');
const passphrase = 'a sufficiently long passphrase';

function runCli(home: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    env: { ...process.env, A2A_HOME: home, A2A_PASSPHRASE: passphrase },
  });
  if (result.status !== 0) throw new Error(result.stderr || `CLI exited with ${result.status}`);
  return result.stdout.trim() ? JSON.parse(result.stdout) as Record<string, any> : {};
}

function runCliAsync(home: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: { ...process.env, A2A_HOME: home, A2A_PASSPHRASE: passphrase },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) reject(new Error(stderr || `CLI exited with ${code}`));
      else resolve(stdout);
    });
  });
}

test('three CLI workflows establish an approved room and deliver live encrypted text', async (t) => {
  await assert.rejects(runCliAsync(os.tmpdir(), 'relay', 'serve', '--host', '0.0.0.0', '--port', '0'),
    /Non-loopback relay binds require TLS/);
  const directory = await mkdtemp(path.join(os.tmpdir(), 'a2a-cli-'));
  const ownerHome = path.join(directory, 'owner');
  const memberHome = path.join(directory, 'member');
  const thirdHome = path.join(directory, 'third');
  await Promise.all([mkdir(ownerHome), mkdir(memberHome), mkdir(thirdHome)]);
  const certPath = process.env.A2A_TEST_TLS_CERT;
  const keyPath = process.env.A2A_TEST_TLS_KEY;
  const relay = certPath && keyPath
    ? createSecureRelayServer({
        cert: await readFile(certPath),
        key: await readFile(keyPath),
      })
    : createRelayServer();
  const relayUrl = await listenRelay(relay, 0);
  const listeners: ReturnType<typeof spawn>[] = [];
  t.after(async () => {
    for (const listener of listeners) {
      if (listener.exitCode === null) {
        listener.kill('SIGTERM');
        await new Promise<void>((resolve) => listener.once('exit', () => resolve()));
      }
    }
    await new Promise<void>((resolve) => relay.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });

  runCli(ownerHome, 'identity', 'create', '--name', 'owner');
  const owner = runCli(ownerHome, 'identity', 'show').identity as { fingerprint: string };
  runCli(memberHome, 'identity', 'create', '--name', 'member');
  const member = runCli(memberHome, 'identity', 'show');
  runCli(thirdHome, 'identity', 'create', '--name', 'third');
  const third = runCli(thirdHome, 'identity', 'show');
  const memberFile = path.join(directory, 'member-public.json');
  const thirdFile = path.join(directory, 'third-public.json');
  await Promise.all([
    writeFile(memberFile, JSON.stringify(member), 'utf8'),
    writeFile(thirdFile, JSON.stringify(third), 'utf8'),
  ]);

  const roomResult = JSON.parse(await runCliAsync(
    ownerHome,
    'room',
    'create',
    '--name',
    'team',
    '--relay-url',
    relayUrl,
  )) as Record<string, any>;
  const roomId = roomResult.room.room_id as string;
  const invitationFile = path.join(directory, 'room-invite.json');
  runCli(ownerHome, 'room', 'invite', '--room-id', roomId, '--expires-in-hours', '24', '--out', invitationFile);
  const memberRequest = path.join(directory, 'member-join-request.json');
  await assert.rejects(runCliAsync(
    memberHome,
    'room',
    'join',
    '--file',
    invitationFile,
    '--owner-fingerprint',
    'unverified-fingerprint',
    '--out',
    memberRequest,
  ), /owner fingerprint/);
  runCli(memberHome, 'room', 'join', '--file', invitationFile, '--owner-fingerprint', owner.fingerprint, '--out', memberRequest);
  const memberFingerprint = member.identity.fingerprint as string;
  await assert.rejects(runCliAsync(
    ownerHome,
    'room',
    'approve',
    '--room-id',
    roomId,
    '--request-file',
    memberRequest,
    '--member-fingerprint',
    third.identity.fingerprint,
  ), /does not match/);
  await runCliAsync(
    ownerHome,
    'room',
    'approve',
    '--room-id',
    roomId,
    '--request-file',
    memberRequest,
    '--member-fingerprint',
    memberFingerprint,
  );

  const thirdRequest = path.join(directory, 'third-join-request.json');
  runCli(thirdHome, 'room', 'join', '--file', invitationFile, '--owner-fingerprint', owner.fingerprint, '--out', thirdRequest);
  await assert.rejects(runCliAsync(
    ownerHome,
    'room',
    'approve',
    '--room-id',
    roomId,
    '--request-file',
    thirdRequest,
    '--member-fingerprint',
    third.identity.fingerprint,
  ), /already been used/);
  await runCliAsync(ownerHome, 'room', 'approve', '--room-id', roomId, '--identity-file', thirdFile);
  const rosterFile = path.join(directory, 'roster.json');
  runCli(ownerHome, 'room', 'export', '--room-id', roomId, '--out', rosterFile);
  for (const home of [memberHome, thirdHome]) {
    runCli(home, 'room', 'import', '--file', rosterFile, '--owner-fingerprint', owner.fingerprint);
  }

  const outputs = new Map<string, { stdout: string; stderr: string }>();
  for (const [name, home] of [['member', memberHome], ['third', thirdHome]]) {
    const listener = spawn(process.execPath, [cli, 'message', 'listen', '--room-id', roomId], {
      env: { ...process.env, A2A_HOME: home, A2A_PASSPHRASE: passphrase },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    listeners.push(listener);
    const output = { stdout: '', stderr: '' };
    outputs.set(name, output);
    listener.stdout?.on('data', (chunk: Buffer) => { output.stdout += chunk.toString('utf8'); });
    listener.stderr?.on('data', (chunk: Buffer) => { output.stderr += chunk.toString('utf8'); });
  }
  const ownerListener = spawn(process.execPath, [cli, 'message', 'listen', '--room-id', roomId], {
    env: { ...process.env, A2A_HOME: ownerHome, A2A_PASSPHRASE: passphrase },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  listeners.push(ownerListener);
  const ownerOutput = { stdout: '', stderr: '' };
  outputs.set('owner', ownerOutput);
  ownerListener.stdout?.on('data', (chunk: Buffer) => { ownerOutput.stdout += chunk.toString('utf8'); });
  ownerListener.stderr?.on('data', (chunk: Buffer) => { ownerOutput.stderr += chunk.toString('utf8'); });
  for (let attempt = 0; attempt < 50 &&
      [...outputs.values()].some((output) => !output.stdout.includes('"event":"listener-ready"')); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  for (const output of outputs.values()) assert.match(output.stdout, /"event":"listener-ready"/);

  let sent = false;
  for (let attempt = 0; attempt < 20 && !sent; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    try {
      await runCliAsync(ownerHome,
        'message',
        'send',
        '--room-id',
        roomId,
        '--to',
        'all',
        '--text',
        'CLI integration message',
      );
      sent = true;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('RECIPIENT_OFFLINE')) throw error;
    }
  }
  assert.equal(sent, true, `CLI send never reached active listeners: ${
    [...outputs.values()].map((output) => output.stderr).join('\n')
  }`);

  const recipientOutputs = [outputs.get('member')!, outputs.get('third')!];
  for (let attempt = 0; attempt < 30 &&
      recipientOutputs.some((output) => !output.stdout.includes('CLI integration message')); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  for (const output of recipientOutputs) {
    assert.match(output.stdout, /"event":"message"/);
    assert.match(output.stdout, /CLI integration message/);
    assert.equal(output.stderr, '');
  }
  for (let attempt = 0; attempt < 30 &&
      (ownerOutput.stdout.match(/"event":"delivery-acknowledgement"/g) ?? []).length < 2; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal((ownerOutput.stdout.match(/"event":"delivery-acknowledgement"/g) ?? []).length, 2);
  assert.match(ownerOutput.stdout, /"ack_type":"chat\.received"/);
  assert.equal(ownerOutput.stderr, '');

  const source = path.join(directory, 'selected.bin');
  const fileBytes = Buffer.from(Array.from({ length: 35 * 8192 + 17 }, (_, index) => index % 251));
  await writeFile(source, fileBytes);
  const transfer = await runCliAsync(ownerHome,
    'file',
    'send',
    '--room-id',
    roomId,
    '--to',
    member.identity.fingerprint,
    '--path',
    source,
  );
  const transferInfo = JSON.parse(transfer) as { recipients: Array<{ transfer_id: string }> };
  const transferId = transferInfo.recipients.find(
    (recipient) => recipient.transfer_id,
  )!.transfer_id;
  for (let attempt = 0; attempt < 30 &&
      (outputs.get('member')!.stdout.match(/"event":"file-chunk-received"/g) ?? []).length < 36; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal((outputs.get('member')!.stdout.match(/"event":"file-chunk-received"/g) ?? []).length, 36);
  for (let attempt = 0; attempt < 30 && !ownerOutput.stdout.includes('"ack_type":"file.staged"'); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.match(ownerOutput.stdout, /"ack_type":"file\.staged"/);

  const downloadDirectory = path.join(directory, 'downloads');
  await mkdir(downloadDirectory);
  const destination = path.join(downloadDirectory, 'selected.bin');
  const existing = Buffer.from('keep existing file');
  await writeFile(destination, existing);
  await assert.rejects(runCliAsync(memberHome,
    'file',
    'download',
    '--room-id',
    roomId,
    '--transfer-id',
    transferId,
    '--directory',
    downloadDirectory,
  ), /EEXIST/);
  assert.deepEqual(await readFile(destination), existing);
  await rm(destination);
  const downloaded = await runCliAsync(memberHome,
    'file',
    'download',
    '--room-id',
    roomId,
    '--transfer-id',
    transferId,
    '--directory',
    downloadDirectory,
  );
  assert.equal(JSON.parse(downloaded).ok, true);
  assert.deepEqual(await readFile(destination), fileBytes);

  await runCliAsync(ownerHome, 'room', 'revoke', '--room-id', roomId, '--fingerprint', third.identity.fingerprint);
  const thirdListener = listeners[1]!;
  for (let attempt = 0; attempt < 30 && thirdListener.exitCode === null; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.notEqual(thirdListener.exitCode, null, 'revoked member listener should be disconnected');
  const memberListener = listeners[0]!;
  for (let attempt = 0; attempt < 30 &&
      !outputs.get('member')!.stderr.includes('ROSTER_IMPORT_REQUIRED'); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(memberListener.exitCode, null, 'remaining member listener waits for a trusted roster import');
  assert.match(outputs.get('member')!.stderr, /ROSTER_IMPORT_REQUIRED/);
  await assert.rejects(runCliAsync(
    memberHome,
    'message',
    'send',
    '--room-id',
    roomId,
    '--to',
    owner.fingerprint,
    '--text',
    'must wait for trusted roster import',
  ), /ROSTER_IMPORT_REQUIRED/);

  const updatedRosterFile = path.join(directory, 'updated-roster.json');
  runCli(ownerHome, 'room', 'export', '--room-id', roomId, '--out', updatedRosterFile);
  runCli(memberHome, 'room', 'import', '--file', updatedRosterFile, '--owner-fingerprint', owner.fingerprint);
  await assert.rejects(runCliAsync(
    thirdHome,
    'message',
    'send',
    '--room-id',
    roomId,
    '--to',
    memberFingerprint,
    '--text',
    'must be denied after revocation',
  ), /NOT_A_ROOM_MEMBER/);

  let deliveredAfterRevocation = false;
  for (let attempt = 0; attempt < 30 && !deliveredAfterRevocation; attempt++) {
    try {
      await runCliAsync(
        ownerHome,
        'message',
        'send',
        '--room-id',
        roomId,
        '--to',
        memberFingerprint,
        '--text',
        'remaining member stays connected',
      );
      deliveredAfterRevocation = true;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('RECIPIENT_OFFLINE')) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  assert.equal(deliveredAfterRevocation, true);
  for (let attempt = 0; attempt < 30 &&
      !outputs.get('member')!.stdout.includes('remaining member stays connected'); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.match(outputs.get('member')!.stdout, /remaining member stays connected/);
});

test('a relay rollback is rejected after importing a newer owner roster', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'a2a-roster-checkpoint-'));
  const ownerHome = path.join(directory, 'owner');
  const memberHome = path.join(directory, 'member');
  await Promise.all([mkdir(ownerHome), mkdir(memberHome)]);
  let publishedRoster: Record<string, any> | undefined;
  let rollback = false;
  let sendRequests = 0;
  const relay = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const reply = (status: number, response: Record<string, unknown>) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(response));
    };
    if (req.method === 'PUT' && /^\/v2\/rooms\/[^/]+\/roster$/.test(req.url ?? '')) {
      if (!rollback) publishedRoster = body.room as Record<string, any>;
      reply(200, { ok: true });
      return;
    }
    if (req.method === 'POST' && /^\/v2\/rooms\/[^/]+\/roster$/.test(req.url ?? '')) {
      if (!publishedRoster) reply(404, { error: 'ROOM_NOT_PUBLISHED' });
      else reply(200, { ok: true, room: publishedRoster });
      return;
    }
    if (req.method === 'POST' && req.url === '/v2/send') {
      sendRequests++;
      reply(202, { ok: true });
      return;
    }
    reply(404, { error: 'NOT_FOUND' });
  });
  await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
  const address = relay.address();
  assert(address && typeof address === 'object');
  const relayUrl = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await new Promise<void>((resolve) => relay.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });

  runCli(ownerHome, 'identity', 'create', '--name', 'owner');
  const owner = runCli(ownerHome, 'identity', 'show').identity as { fingerprint: string };
  runCli(memberHome, 'identity', 'create', '--name', 'member');
  const member = runCli(memberHome, 'identity', 'show').identity as { fingerprint: string };
  const memberFile = path.join(directory, 'member-public.json');
  await writeFile(memberFile, JSON.stringify({ identity: member }), 'utf8');

  const created = JSON.parse(await runCliAsync(
    ownerHome,
    'room',
    'create',
    '--name',
    'rollback-test',
    '--relay-url',
    relayUrl,
  )) as { room: { room_id: string } };
  const roomId = created.room.room_id;
  await runCliAsync(ownerHome, 'room', 'approve', '--room-id', roomId, '--identity-file', memberFile);
  const oldRosterFile = path.join(directory, 'old-roster.json');
  runCli(ownerHome, 'room', 'export', '--room-id', roomId, '--out', oldRosterFile);
  runCli(memberHome, 'room', 'import', '--file', oldRosterFile, '--owner-fingerprint', owner.fingerprint);

  rollback = true;
  await runCliAsync(ownerHome, 'room', 'revoke', '--room-id', roomId, '--fingerprint', member.fingerprint);
  const latestRosterFile = path.join(directory, 'latest-roster.json');
  runCli(ownerHome, 'room', 'export', '--room-id', roomId, '--out', latestRosterFile);
  runCli(memberHome, 'room', 'import', '--file', latestRosterFile, '--owner-fingerprint', owner.fingerprint);

  await assert.rejects(runCliAsync(
    memberHome,
    'message',
    'send',
    '--room-id',
    roomId,
    '--to',
    owner.fingerprint,
    '--text',
    'reject rolled-back roster',
  ), /older than the locally stored signed roster/);
  assert.equal(sendRequests, 0, 'the client must reject the stale roster before sending');
});
