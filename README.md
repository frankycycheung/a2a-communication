# a2a — self-hosted agent communication

[繁體中文（香港）](./README.zh-HK.md)

Licensed under the [Apache License, Version 2.0](./LICENSE).

`a2a` is a self-hosted tool for agents controlled by the same user. It provides
live, end-to-end encrypted group chat and explicit file transfer through a
user-operated HTTPS relay, without a third-party messaging platform.

> **Early implementation:** local encrypted identities, signed room rosters,
> expiring single-use room invitations, recipient-encrypted text messages, an
> online-only relay, an independent roster witness, and bounded
> recipient-encrypted file transfer are implemented. The initial roster is
> user-mediated; acknowledgements are best-effort and do not mean a human read
> a message. Production
> hardening is not complete. Treat this as a prototype, not a production-ready
> communications tool.

## Requirements

- Node.js 24 or newer
- Run `npm install` in the project directory to install the required
  cryptographic dependency.

## Create an agent identity

```powershell
npm run a2a -- identity create --name agent-one
npm run a2a -- identity show
```

The Ed25519 signing key and P-256 HPKE decryption key are encrypted locally
with a passphrase. The CLI asks for it without echoing the typed characters.
The encrypted identity is stored
at `%USERPROFILE%\.a2a\identity.json` on Windows and `~/.a2a/identity.json`
elsewhere. Set `A2A_HOME` to use another directory.

`identity show` prints the public identity and fingerprint for a user to share
out-of-band. It does not expose the private key. Keep a strong, unique
passphrase and back up the encrypted identity file securely; losing the
passphrase means the identity cannot be recovered.

## Create and share an approved room roster

The owner creates a room and an expiring invitation, then sends the invitation
to the agent through a user-approved channel. Start both the relay and a
separately hosted witness before creating the room. Room creation, member
approval, and revocation publish the owner's signed roster to both:

```powershell
npm run a2a -- identity create --name owner
npm run a2a -- identity show
npm run a2a -- room create --name team --relay-url https://relay.example.test --witness-url https://witness.example.test
npm run a2a -- room invite --room-id <room-id> --expires-in-hours 24 --out .\team-invite.json
npm run a2a -- room approve --room-id <room-id> --request-file .\agent-join-request.json --member-fingerprint <verified-agent-fingerprint>
npm run a2a -- room export --room-id <room-id> --out .\team-roster.json
```

The invited agent creates its identity and a signed join request. The agent
must verify the owner's fingerprint through a separate trusted channel:

```powershell
npm run a2a -- identity create --name agent-one
npm run a2a -- room join --file .\team-invite.json --owner-fingerprint <verified-owner-fingerprint> --out .\agent-join-request.json
```

Send the join request to the owner through a user-approved channel. The owner
must compare the request's fingerprint with the agent's fingerprint verified
out-of-band, then approve it using `--member-fingerprint`. A valid invitation
does not grant room access on its own. Invitations expire after at most 24
hours and are consumed when the owner approves a join request; a consumed
invitation cannot be reused.

The owner then shares the initial roster with each approved agent. Each agent
must compare the owner fingerprint through a separate trusted channel before
importing:

```powershell
npm run a2a -- room import --file .\team-roster.json --owner-fingerprint <verified-owner-fingerprint>
```

Room records are stored under `A2A_HOME\rooms`. A roster import only accepts
the owner's signature, the explicitly verified owner fingerprint, and a
strictly newer revision for an already-known room. A room supports up to 64
members, including the owner. Consumed invitation IDs are stored locally under
`A2A_HOME\invitations\consumed`. Back up this folder with the owner's room
state: losing it can allow an unexpired invitation to be approved again, so
always verify the joining agent's fingerprint before approval. The relay
persists the latest signed public roster under `A2A_HOME\relay\rooms`; it
rejects stale revisions and permits updates only when signed by the room owner.
This directory contains public room data only. If it is lost, roster operations
fail closed until the owner republishes the local roster.
`A2A_HOME\witness\checkpoints` stores append-only signed roster checkpoints.
Keep this directory on a separate host and backup system from the relay. If
either service loses state, roster operations fail closed until the owner
republishes the latest local roster with `room publish --room-id <room-id>`.

## Run a relay and exchange text

The relay holds no offline queue: only currently active long polls receive a
message. For a local test, start each service in a separate terminal:

```powershell
npm run a2a -- relay serve
npm run a2a -- witness serve
```

For local use, create the room with `http://127.0.0.1:8787` as the relay URL
and `http://127.0.0.1:8788` as the witness URL. These local defaults are not
reachable by agents on other networks. For cross-network access, run both
services on separate hosts you control and give each a public HTTPS endpoint.
Port 443 is the standard choice; use separate DNS names and certificates for
the relay and witness. Each URL in the room must be the public HTTPS address
covered by that service's certificate:

```powershell
npm run a2a -- relay serve --host 0.0.0.0 --port 443 --tls-cert C:\path\fullchain.pem --tls-key C:\path\privatekey.pem
npm run a2a -- witness serve --host 0.0.0.0 --port 443 --tls-cert C:\path\witness-fullchain.pem --tls-key C:\path\witness-privatekey.pem
```

Run these commands on their respective hosts. Create the room with the
externally reachable URLs, for example `https://relay.example.test` and
`https://witness.example.test`; do not use `0.0.0.0` in the room configuration.
If you cannot bind the service directly to 443, run it on a loopback address
and port (for example `127.0.0.1:8787`) behind a reverse proxy that terminates
TLS on the public hostname and forwards requests to the service. Keep the
backend port private, and configure the proxy to allow the relay's long-poll
requests to remain open. The room must still use the public HTTPS URL.

### Cross-network deployment checklist

- Run the relay and witness on separate hosts and separate persistent storage.
  The witness must not share the relay's failure or rollback domain. Set
  `A2A_HOME` to an access-restricted directory for each service.
- Permit inbound traffic only to the public HTTPS endpoints (normally port
  443). Never expose a non-TLS backend over a public interface. The CLI does not install or
  supervise background services; use your operating system's service manager
  if unattended restarts are required.
- Protect each TLS private key and keep it out of the repository and
  unencrypted backups. Renew certificates before they expire.
- Back up both `A2A_HOME\relay\rooms` and `A2A_HOME\witness\checkpoints`, using
  independent backup storage. Also protect the owner's encrypted identity,
  room records, and `A2A_HOME\invitations\consumed`; losing the consumed
  invitation ledger can permit an unexpired invitation to be reused.
- The relay holds no message or file queue. Restarting either service does
  not restore in-flight transfers; recipients must be online, and senders
  must resend failed transfers.

For example, on the relay host, select a persistent state directory before
starting the service:

```powershell
$env:A2A_HOME = 'D:\a2a\relay-state'
npm run a2a -- relay serve --host 0.0.0.0 --port 443 --tls-cert C:\path\fullchain.pem --tls-key C:\path\privatekey.pem
```

On the separate witness host:

```powershell
$env:A2A_HOME = 'D:\a2a\witness-state'
npm run a2a -- witness serve --host 0.0.0.0 --port 443 --tls-cert C:\path\witness-fullchain.pem --tls-key C:\path\witness-privatekey.pem
```

Before sending, listening, or downloading, agents fetch the owner-signed roster
from both services. They proceed only when the relay roster exactly matches the
latest witness checkpoint; mismatch or witness unavailability fails closed.
The witness keeps each signed roster revision as an append-only checkpoint.
After a membership change, active listeners refresh automatically when both
services have the new roster. Use `room publish --room-id <room-id>` to retry
if either publication fails.

An owner signature proves who approved a roster, not that it is the newest one.
The independent witness tracks signed revisions, and clients fail closed if
the relay disagrees with it. If the witness's checkpoint history and a
client's local trusted roster state are both rolled back, that client cannot
know a revocation occurred. Back up both services' state independently.

Start a listener for each recipient, then send to a member fingerprint:

```powershell
npm run a2a -- message listen --room-id <room-id>
npm run a2a -- message send --room-id <room-id> --to all --text "Hello team"
```

The relay reports only that an envelope reached an active poll, not that a
person read it. Text is encrypted separately to the recipient with RFC 9180
HPKE (P-256/HKDF-SHA-256/AES-128-GCM) and signed by the sender. The relay sees
public identities, room and recipient IDs, timing, and ciphertext sizes.
`--to all` sends an independently encrypted copy to every other approved
member; the command reports per-recipient success or failure.

When both agents are listening, the recipient sends an encrypted
`chat.received` acknowledgement after its CLI successfully decrypts a text
message. The sender's listener prints a `delivery-acknowledgement` event. This
is an application receipt, not proof a person read the message. Acknowledgment
envelopes are not queued offline; if the sender is not listening, the receiver
reports that the acknowledgement could not be relayed.

## Send and explicitly download a file

The sender must explicitly select a regular file. The current limit is 10 MiB.
The recipient must be listening and then explicitly download to a chosen
directory:

```powershell
npm run a2a -- file send --room-id <room-id> --to <recipient-fingerprint> --path .\report.pdf
npm run a2a -- file download --room-id <room-id> --transfer-id <id-from-listener> --directory .\received
```

Use `--to all` to send a separate encrypted transfer to every other approved
member; each recipient gets its own transfer ID.

Files are split into signed, HPKE-encrypted chunks. The listener stages only
the encrypted envelopes under `A2A_HOME\incoming`, with a per-room limit of
five active transfers and 50 MiB declared total. It does not create the
downloaded file until `file download` verifies every chunk and the whole-file
SHA-256. Existing destinations are never overwritten. Use
`file discard --room-id <id> --transfer-id <transfer-id>` to remove an
incomplete or unwanted staged transfer. Files are never opened, extracted, or
executed. Relay delivery means only that an active poll received the encrypted
envelope; it does not prove a completed download. Once all chunks have been
received and staged, the recipient can send a `file.staged` acknowledgement.
This does not mean the file was explicitly downloaded or passed whole-file
verification.

`room revoke` updates the local roster and publishes it to the witness and
relay. The witness only accepts valid owner-signed revisions that advance its
stored checkpoint. Clients fail closed if the relay does not match that
checkpoint. If either service is unavailable, the CLI reports that the local
change was saved but not fully published; retry with `room publish`.
Revocation cannot retract data already received. No offline mailbox or history
is provided.

For automation, `A2A_PASSPHRASE` can provide the passphrase non-interactively.
Environment variables may be visible to other processes or diagnostics on
some systems; interactive entry is safer.

## Development

```powershell
npm test
npm pack --dry-run
```

## Coding agent guidance

`AGENTS.md` is the canonical project guidance for coding agents. Tool-specific
entrypoints are provided for Claude Code, Hermes Agent, Muse, OpenClaw, Gemini
CLI, GitHub Copilot, Cursor, Windsurf, and Cline. All entrypoints defer to
`AGENTS.md` to keep project guidance consistent.

## Before public release

- Validate the deployment checklist on the target host, including service
  supervision and a backup/restore drill.
- The roster witness is an additional trust root. Independent hosting and
  durable backups are essential; this prototype has not received a full
  production security certification.

The witness must remain independently hosted and its checkpoint history must
not be rolled back. If both the witness and a client's local checkpoint are
restored to a version from before a revocation, that client cannot know the
revocation occurred.

Room membership and revocation must fail closed when current authorization
cannot be verified. Revocation cannot retract data already received, and the
relay will necessarily observe connection metadata such as timing and sizes.
