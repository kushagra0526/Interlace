# Interlace

A real-time collaborative code editor built on a custom CRDT — no Yjs, no Automerge, no operational-transform library.

---

## What it is

Two (or more) users open the same room URL and edit a shared document simultaneously. Every keystroke is converted into a CRDT operation, broadcast over Socket.io, persisted to MongoDB, and applied independently on every client. Because the CRDT is designed so that concurrent operations commute, all replicas converge to the same text without any central coordinator deciding who "wins".

The editor surface is CodeMirror 6. The backend is Express + Socket.io. Persistence is MongoDB (append-only ops log). There is no lock, no lock manager, and no operational-transform server.

---

## The algorithm: Replicated Growable Array (RGA)

### Core idea

RGA represents a document as a linked list of character nodes. Each node carries:

- `id` — a `{ siteId, clock }` pair that uniquely identifies the node across all replicas. `siteId` is a random string generated once per browser session; `clock` is a local integer incremented on every insert.
- `value` — the character.
- `afterId` — the id of the node this character was inserted after (its left neighbour at insertion time), or `null` for the document start.
- `isDeleted` — a tombstone flag. Nodes are never physically removed.

**Insert** places a new node immediately after the node identified by `afterId`. If two nodes share the same `afterId` (concurrent inserts at the same position), they are ordered by `siteId` descending — the lexicographically greater `siteId` comes first. This is the tie-break rule.

**Delete** sets `isDeleted: true`. The node stays in the list as a tombstone so that any node that was inserted *after* it can still be located by `afterId`.

**toText** walks the list, skips tombstones, and joins the remaining characters.

### Worked example: concurrent insert at the same position

Initial document: `"ac"` — two nodes with ids `{A,0}` (value `"a"`) and `{A,1}` (value `"c"`).

User A (siteId `"zz"`) and User B (siteId `"aa"`) both insert `"b"` between `"a"` and `"c"` at the same time, while offline from each other. Both produce an insert with `afterId = {A,0}`.

When the operations are exchanged:

| Node id   | value | afterId | siteId used for tie-break |
|-----------|-------|---------|---------------------------|
| `{zz, 0}` | `"b"` | `{A,0}` | `"zz"`                    |
| `{aa, 0}` | `"b"` | `{A,0}` | `"aa"`                    |

Both replicas scan forward from `{A,0}` looking for nodes that also point to `{A,0}` and have a greater `siteId`. `"zz" > "aa"`, so `{zz,0}` is placed first regardless of which replica processes the ops first or in which order they arrive.

**Replica 1** (received A's op first, then B's): inserts `{zz,0}`, then inserts `{aa,0}` — scan finds `{zz,0}` already there with higher siteId, so `{aa,0}` goes after it. Result: `"a"` → `{zz,0}:"b"` → `{aa,0}:"b"` → `"c"` → `"abbc"`.

**Replica 2** (received B's op first, then A's): inserts `{aa,0}`, then inserts `{zz,0}` — scan finds nothing blocking `{zz,0}`, so it goes before `{aa,0}`. Same result: `"abbc"`.

The tie-break is deterministic and purely local — no coordination needed.

---

## Consistency guarantee

This system provides **Strong Eventual Consistency (SEC)**:

> Any two replicas that have received the same set of operations will be in identical states, regardless of the order in which those operations were delivered.

In practice this means:

- Two clients can edit simultaneously while offline and never produce a conflict that requires human resolution.
- When they reconnect, the merge is automatic and deterministic.
- The system does not guarantee that users see each other's edits *immediately* (that depends on network latency), but it guarantees that once all ops have propagated, every client shows the same document.

SEC is weaker than linearisability (there is no single "current" state of the document — replicas may temporarily diverge) but stronger than eventual consistency (convergence is guaranteed by the algorithm, not just hoped for).

---

## Architecture

```
┌─────────────────────────────────────────────────────┐
│  Browser (Client A)          Browser (Client B)      │
│                                                       │
│  CodeMirror editor           CodeMirror editor        │
│       │ change event              ▲                   │
│       ▼                           │                   │
│  Local RGA                   Local RGA                │
│  insert / delete             insert / delete          │
│       │ crdt-op emit              │ crdt-op recv      │
└───────┼───────────────────────────┼───────────────────┘
        │         Socket.io         │
        ▼                           ▼
┌──────────────────────────────────────────────────────┐
│  Express + Socket.io server                           │
│                                                       │
│  join-room ──► replayRoom() ──► emit("joined")        │
│                    │                                  │
│  crdt-op ──► enqueueOp() ──► insertOne() ──► to(room) │
│                    │                                  │
│              per-room write queue                     │
│         (guarantees DB order = broadcast order)       │
└────────────────────────────┬─────────────────────────┘
                             │
                             ▼
                    ┌─────────────────┐
                    │    MongoDB       │
                    │   ops collection │
                    │                 │
                    │  { roomId,       │
                    │    op,           │
                    │    ts }          │
                    │                 │
                    │  sorted by _id  │
                    │  on replay      │
                    └─────────────────┘
```

### Ops log and replay

Every CRDT operation is stored as a document in the `ops` collection tagged with `roomId` and a MongoDB `_id` (which is chronologically ordered by default). When a new client joins a room, the server fetches all ops for that room sorted by `_id`, replays them into a fresh RGA instance, and sends the resulting text to the client as the initial document state. The client seeds its local RGA from that text and is immediately in sync.

This means there is no "document state" stored in MongoDB — only the append-only log of operations. The current state is always derived by replaying history.

---

## Offline-reconnect design

When a client loses its connection while the user continues typing, those ops are queued locally rather than dropped. On reconnect, the following sequence is enforced:

1. **Re-join first.** The reconnected socket is a brand-new object with no server-side auth state. `join-room` is emitted immediately on `connect` to re-establish the socket's authorised room.

2. **Flush the queue.** Once the server confirms the join (via the `joined` event), the locally queued ops are emitted in original order. An acknowledgement on the last op confirms that all ops have been persisted to MongoDB before the next step.

3. **Fetch the merged state.** Only after the flush is confirmed does the client re-issue `join-room` to receive the server's current document — which now includes both the client's queued ops and any ops sent by other clients during the outage.

4. **Replace the local RGA.** The client seeds a fresh RGA from the server's merged text.

### Why this order matters

If the local RGA were replaced first (seeded from the server's current state), the queued ops would have `afterId` references pointing to nodes that exist in the *old* local RGA but not in the freshly-seeded one. Attempting to apply them would throw `RGA: unknown id` — the same bug class fixed on the server's replay path. Flushing while the local RGA is still intact guarantees all `afterId` references are valid.

---

## Security

### Room-scoped JWT auth

On `join-room`, the server issues a JWT signed with `JWT_SECRET` (HMAC-SHA256, no external library — uses Node's built-in `crypto` module). The payload contains `{ roomId, iat }` and expires after 24 hours. The client stores the token in memory (not localStorage) and presents it on reconnect.

The server verifies the token on `join-room`. If invalid or expired it fails open — issues a fresh token and allows the join — because this is a portfolio project, not a security-critical application.

`crdt-op` events from any socket that has not completed a `join-room` handshake are silently dropped, preventing unauthenticated op injection.

**What this does not protect against:** anyone with the room URL can join. Auth is room-scoped, not identity-based. There is no user account system.

### Per-socket rate limiting

A token bucket (50 ops/sec capacity, continuous refill) is maintained per connected socket in memory. Ops that exceed the limit are dropped without persisting or broadcasting, and the client receives a `rate-limited` event to show a UI warning. Bucket state is cleaned up on disconnect.

---

## Known limitations

### O(n) position lookup per keystroke

Converting a CodeMirror document position to an RGA node id requires scanning the visible node list from the beginning. This is O(n) in document length and happens on every transaction. For the single-editor, typical-document-size use case this is imperceptible. For large documents or high-frequency collaborative edits, the correct upgrade path is a balanced order-statistic tree (e.g. a skip list or a finger tree) that supports O(log n) rank queries.

### No tombstone garbage collection

Deleted characters remain in the RGA as tombstones forever, and every op is retained in the MongoDB ops log. Both grow without bound. A production implementation would need a compaction pass: once a deletion has been acknowledged by all known replicas (tracked via vector clocks), the tombstone can be physically removed and the op log pruned. This requires knowing the set of live replicas, which introduces its own coordination problem.

### No undo/redo

Undo is non-trivial for CRDTs. A local undo would need to invert the last operation — but if another user has since inserted text *after* a character that the local user wants to delete, that character's node is now referenced by `afterId` in the remote user's ops. Deleting it would tombstone an anchor that other nodes depend on, producing unexpected results. Correct CRDT undo requires either causal undo (reversing the entire causal future of an op, which affects other users) or a separate undo log that generates new compensating operations rather than inverting old ones. Neither is implemented here.

### Auth is link-based, not identity-based

Anyone who knows a room URL can join and edit. The JWT prevents a socket from emitting ops to a room it never joined in the current session, but it does not prevent a new browser session from joining with a fresh token. There is no concept of room ownership, user accounts, or access control lists.

---

## How to run locally

### Prerequisites

- Node.js 24+
- A MongoDB Atlas cluster (or local MongoDB instance)

### Environment variables

Create `backend/.env`:

```
MONGODB_URI=mongodb+srv://<user>:<password>@<cluster>.mongodb.net/?appName=<app>
JWT_SECRET=<a long random string>
```

### Install and run

**Backend** (terminal 1):

```bash
cd backend
npm install
npm run dev
# Starts on :3001 with --watch
```

**Frontend** (terminal 2):

```bash
cd frontend
npm install
npm run dev
# Starts on :5173
```

Open `http://localhost:5173/room/any-room-name` in two browser tabs to test collaboration. The room name is arbitrary — sharing the URL is all that is needed to join the same room.

---

## Test coverage

An automated integration test (`test-reconnect.js`) runs against the live backend using `socket.io-client` directly — no browser, no mocking. It covers:

- **Normal sync:** Client A types `"hello"`, Client B receives and converges.
- **Offline edit:** Client A disconnects, types `" world"` locally (queued).
- **Concurrent edit:** Client B types `"!"` while A is offline, persisted to MongoDB.
- **Reconnect + merge:** A reconnects, flushes its queue, fetches the merged document. Final state on both clients is `"hello! world"` — both clients' edits present, no data lost.
- **JWT issuance:** Server issues a fresh token on join; reconnect presents the stored token.
- **Rate limiting:** A burst of 60 ops triggers `rate-limited` events as expected.

All assertions pass. The test is runnable with:

```bash
# With backend already running on :3001
node test-reconnect.js
```
