# a2a — self-hosted agent communication

[繁體中文（香港）](./README.zh-HK.md)

Licensed under the [Apache License, Version 2.0](./LICENSE).

`a2a` is a self-hosted tool for agents controlled by the same user. It provides
live, end-to-end encrypted group chat and explicit file transfer through a
user-operated HTTPS relay, without a third-party messaging platform.

> **Early implementation:** local encrypted identities, signed room rosters,
> expiring single-use room invitations, recipient-encrypted text messages, an
> online-only relay with authenticated roster publication/refresh and
> relay-enforced revocation, and bounded recipient-encrypted file transfer are
> implemented. Initial and post-change roster exchange requires user-mediated
> distribution and import; acknowledgements are best-effort and do not mean a
> human read a message. Production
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
to the agent through a user-approved channel. Start the relay before creating
the room; room creation, member approval, and revocation publish the owner's
signed roster to it automatically:

```powershell
npm run a2a -- identity create --name owner
npm run a2a -- identity show
npm run a2a -- room create --name team --relay-url https://relay.example.test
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
fail closed until the owner republishes the local roster. Run
`room publish --room-id <room-id>` to retry publication if an automatic update
fails.

## Run a relay and exchange text

The relay holds no offline queue: only currently active long polls receive a
message. For a local test, start:

```powershell
npm run a2a -- relay serve
```

For cross-network access, use a real certificate and bind to a public
interface. The room's relay URL must be the public HTTPS address covered by
that certificate:

```powershell
npm run a2a -- relay serve --host 0.0.0.0 --port 8787 --tls-cert C:\path\fullchain.pem --tls-key C:\path\privatekey.pem
```

The room must be created with the externally reachable relay URL, for example
`https://relay.example.test:8787`, even though the relay binds to `0.0.0.0`.

### Cross-network deployment checklist

- Run the relay on a host you control. Set `A2A_HOME` to a persistent,
  access-restricted directory; keep each agent's identity data separate from
  the relay's state.
- Permit inbound traffic only to the HTTPS relay port. Never expose a
  non-TLS relay over a public interface. The CLI does not install or supervise
  a background service; use your operating system's service manager if
  unattended restarts are required.
- Protect the TLS private key and keep it out of the repository and backups
  that are not encrypted. Renew certificates before they expire.
- Back up the relay's `A2A_HOME\relay\rooms` directory. Also protect the
  owner's encrypted identity, room records, and
  `A2A_HOME\invitations\consumed`; losing relay state requires republishing
  rosters, while losing the consumed-invitation ledger can permit an
  unexpired invitation to be reused.
- After each membership change, export the latest owner-signed roster,
  distribute it to every member through a separate trusted channel, and have
  each member import it before continuing. This is required for clients to
  detect a relay rollback below their trusted revision checkpoint.
- The relay holds no message or file queue. Restarting it does not restore
  in-flight transfers; recipients must be online, and senders must resend
  failed transfers.

For example, in PowerShell, select the relay's persistent state directory
before starting it:

```powershell
$env:A2A_HOME = 'D:\a2a\relay-state'
npm run a2a -- relay serve --host 0.0.0.0 --port 8787 --tls-cert C:\path\fullchain.pem --tls-key C:\path\privatekey.pem
```

Before sending, listening, or downloading, agents fetch the owner-signed roster
from the relay using an authenticated request. The locally stored roster is the
trusted revision checkpoint: if the relay offers a newer revision, the
operation fails closed until the owner-distributed roster is verified and
imported with `room import`. Listeners pause polling and resume after that
import. The relay enforces membership from its stored roster.

An owner signature proves who approved a roster, not that it is the newest one.
After every membership change, distribute the owner's newly exported roster to
all members over a separate trusted channel and have them import it before
continuing. This lets clients detect a relay rollback below the imported
checkpoint. A client that has not received the new checkpoint cannot know that
a revocation occurred if a compromised or rolled-back relay serves its old
roster. Back up the relay's roster state.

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

`room revoke` updates the local roster and publishes it to the relay. On
successful publication, the relay denies revoked members according to its
stored roster. Remaining members must import the newly exported roster; their
listeners pause until the import, then resume automatically. If the relay is
unavailable, the CLI reports that the local change was saved but not published;
retry with `room publish`. Revocation cannot retract data already received.
No offline mailbox or history is provided.

For automation, `A2A_PASSPHRASE` can provide the passphrase non-interactively.
Environment variables may be visible to other processes or diagnostics on
some systems; interactive entry is safer.

## Development

```powershell
npm test
npm pack --dry-run
```

## Before public release

- Validate the deployment checklist on the target host, including service
  supervision and a backup/restore drill.
- The latest roster-checkpoint changes received an independent source review
  with no new findings. This is not a production-readiness certification.

The relay cannot tell a client about a revocation the client has not learned
about. Preventing that case automatically requires a separate freshness witness.

Room membership and revocation must fail closed when current authorization
cannot be verified. Revocation cannot retract data already received, and the
relay will necessarily observe connection metadata such as timing and sizes.
