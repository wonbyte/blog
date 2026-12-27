---
title: 'stratadb: I built a distributed database out of tiny SQLite files'
date: 2026-12-01
tags: ['cloudflare', 'durable-objects', 'databases', 'distributed-systems']
description: 'Sharding, online resharding, MVCC, two-phase commit and point-in-time restore, built on Workers and SQLite Durable Objects. No servers. Then the database found a bug in the CI system that builds it.'
ogImage: '/images/stratadb/og.png'
---

Here is a bank transfer:

```bash
curl -X POST "$URL/ledger/transfers" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: rent-december" \
  -d '{"fromAccount":"alice","toAccount":"bob","amount":120000}'
```

Alice and Bob live on different machines. Pull the plug on either one halfway through, send the request three more times out of panic, and reshard the whole cluster while it happens. Bob gets paid exactly once. The money in the system still adds up to zero.

That is [stratadb](https://github.com/wonbyte/stratadb), a sharded, transactional key-value and ledger database. It runs entirely on Cloudflare: Workers in front, SQLite Durable Objects behind them, R2 underneath. There is not a single server, container or VM in it that I have to keep alive.

(It is TypeScript again. The borrow checker has stopped returning my calls.)

## Why build a database

Durable Objects are one of my favorite pieces of infrastructure. Each one is a tiny single-threaded program with its own SQLite database, living close to whoever uses it. One object is a perfect little database.

The catch is in the word "one". A single object handles one thing at a time and holds a bounded amount of data. That is wonderful for a chat room or a game lobby. It is not a bank.

So I wanted to know: if you take a few dozen of these perfect little databases and teach them to cooperate, how close can you get to a real distributed database? Not a toy that works on the happy path. The real thing, with the boring guarantees that make databases trustworthy:

- **Linearizable keys**, with versions and compare-and-set.
- **Multi-key ACID transactions** with snapshot reads.
- **A double-entry ledger** where money is conserved across machines.
- **Online resharding**, adding shards while traffic keeps flowing.
- **Exactly-once writes**, no matter how often a client retries.
- **Backups** you can restore to any point in time.

Spoiler: pretty close. Getting there was the most fun I have had with a keyboard in years.

## The idea in one picture

[![stratadb architecture: a Worker in front of Directory, Coordinator and Shard Durable Objects, with KV, the Cache API and R2](/images/stratadb/architecture.svg)](/images/stratadb/architecture.svg)

Four kinds of things, each one a Cloudflare primitive doing what it is best at:

- The **Worker** is the front door. It checks the bearer token, rate-limits, works out which shard owns your key, and serves cached reads. It keeps no state.
- **Shards** are SQLite Durable Objects. Each owns a set of slots and stores everything in them: key-value data with every version, ledger accounts, in-flight transfer holds and a change log.
- The **Directory** is a single Durable Object that owns the shard map, the source of truth for who owns what. It is also the only thing allowed to move data between shards.
- A **Coordinator** is a Durable Object created per cross-shard transfer, which runs two-phase commit for that transfer and nothing else.

Workers KV, the Cache API and R2 play supporting roles: a fast routing hint, a read cache and backup storage.

## Keys, slots and a map that is allowed to be wrong

Every key hashes to one of **256 fixed slots**. Slots, not keys, are assigned to shards. This is the whole sharding scheme, and it fits on a napkin:

```ts
export function slotOf(text: string): number {
  const hash = hash32(routingKey(text)) // FNV-1a over the UTF-8 bytes
  // Fold the high bits into the low bits before reducing: the low bits of
  // FNV alone are its weakest.
  return ((hash ^ (hash >>> 16)) >>> 0) % SLOT_COUNT
}
```

[![Keys hash to slots and slots belong to shards, shown as a 16 by 16 grid of slots coloured by shard](/images/stratadb/slots.svg)](/images/stratadb/slots.svg)

`routingKey` is where the one clever trick lives. If a key contains `{braces}`, only the text inside them is hashed. So `{order:42}:header` and `{order:42}:lines` always land in the same slot (236, if you are curious), which means they can be read and written in one transaction. Redis Cluster calls these hash tags. I stole the idea without shame.

Now, every Worker needs the shard map on every request, and it runs in hundreds of locations. Asking the Directory every time would make one object the bottleneck for the whole planet. So the Directory publishes a copy to Workers KV, which every location can read cheaply.

KV is eventually consistent, though. Its copy can lag behind by a minute or so. So stratadb follows a simple rule: **the KV copy is only a hint**. Each shard durably records which slots it owns, and refuses anything else.

[![Sequence diagram: a stale hint sends a request to the old owner, which refuses, and the Worker retries with the authoritative map](/images/stratadb/stale-map.svg)](/images/stratadb/stale-map.svg)

A stale map costs one extra round trip. It can never produce a wrong answer, because the shard that receives the request is the one that checks. And when many requests in the same Worker discover the same stale map at once, they share a single read from the Directory instead of stampeding it.

## Resharding without a maintenance window

Going from 4 shards to 8 is one request:

```bash
curl -X POST "$URL/admin/rebalance" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -d '{"shardCount":8}'
# {"version":1,"plannedMoves":128}
```

The planner computes the smallest set of moves: every old shard keeps half its slots and hands the other half to one new shard. 128 slots, exactly the minimum.

[![Online resharding: the slot grid before and after going from 4 to 8 shards, and the timeline of one slot move](/images/stratadb/resharding.svg)](/images/stratadb/resharding.svg)

Then the Directory moves them one at a time. The order of steps is the entire safety argument:

1. Write the move down.
2. Freeze the slot on the source shard (`owned` to `exporting`) and open it on the target (`importing`).
3. Copy its rows to the target in pages.
4. Commit the new map version, in one SQLite transaction.
5. Activate the slot on the target (`importing` to `owned`).
6. Release and purge the slot on the source.

The source stops serving **before** the target starts. A key is never writable on two shards at once, not even for a millisecond. The price is a freeze that lasts the whole move: the slot stops serving at step 2 and only serves again at step 5. A slot is one 256th of the data, and its rows travel in pages of up to 200, so for a slot of modest size that is well under a second. Requests that hit it wait a moment and, at worst, get a `503` with `Retry-After`.

I will take "briefly unavailable" over "briefly inconsistent" every single time. One of those is a retry. The other is a support ticket.

Every step is persisted before it is acted on, and every step is safe to repeat. If the Directory is evicted in the middle of a move (Cloudflare is allowed to do that whenever it likes), its alarm wakes it up and it carries on from the last step it wrote down. Running locally, all 128 moves finished in under five seconds, and the invariant audit at the end came back clean.

## Every value has a version

Shards never overwrite anything. Each write creates a new version of a key, numbered by the slot's commit sequence, and old versions stick around for five minutes. That one decision paid for a surprising number of features:

```bash
curl -i -X PUT "$URL/kv/user:42" -H "Authorization: Bearer $TOKEN" -d 'Ada'
# HTTP/1.1 201 Created
# etag: "1"

curl -i -X PUT "$URL/kv/user:42" -H "Authorization: Bearer $TOKEN" \
  -H 'If-Match: "1"' -d 'Ada Lovelace'
# HTTP/1.1 200 OK          (send it again and you get 412)
```

- **The version is the ETag**, so compare-and-set is plain HTTP: `If-Match` for updates and `If-None-Match: *` for create-only.
- **Snapshot reads** read the newest version at or below a snapshot number. A multi-key read sees one consistent moment in time.
- **Transactions are optimistic.** The client lists every key it read along with the version it saw, plus what it wants to write. The shard re-checks the reads and applies all the writes in one SQLite transaction, or answers `409` and changes nothing. Listing reads, not just writes, is what prevents write skew.

```bash
curl -X POST "$URL/transactions/commit" -H "Authorization: Bearer $TOKEN" \
  -H 'Idempotency-Key: order-7-paid' \
  -d '{"reads":[{"key":"{order:7}:status","version":null}],
       "writes":[{"key":"{order:7}:status","value":"paid"},
                 {"key":"{order:7}:total","value":"4200"}]}'
# {"snapshot":1}
```

### A cache that is never stale by accident

Versions also solved the problem I was dreading most: caching.

Cache invalidation is famously one of the two hard problems in computer science. stratadb cheats. It caches values under `(key, version)`, and a given version of a key never changes meaning. A cached entry can never be wrong. At worst it is not the newest one.

[![The cached read path: default reads confirm the version with the shard, max-stale reads skip that check, and snapshot reads bypass the cache](/images/stratadb/read-cache.svg)](/images/stratadb/read-cache.svg)

So a normal read asks the shard a tiny question, "what is the current version?", and takes the value from the cache. It is exactly as fresh as an uncached read. Clients that prefer speed can send `Cache-Control: max-stale=30` and skip the shard entirely. Every response carries a snapshot number, and sending it back as `x-stratadb-min-snapshot` guarantees you read your own writes even from the cache.

Every response also tells you which path it took in an `x-stratadb-cache` header. I like a database that shows its work.

One catch: the Cache API only works on a custom domain. On a `*.workers.dev` URL, which is where my deployment first lived, cache calls quietly do nothing. Reads there were still correct, they just always came from the shard, and `x-stratadb-cache` honestly reported a `miss` where I expected a `hit`. The fix was one line of config: stratadb now answers on `db.wonbyte.dev`, and the cache does its job.

## Moving money between machines

A transfer between two accounts on the same shard is one local SQLite transaction, which is the easy case. When Alice and Bob live on different shards, there is no transaction that spans both. That is what two-phase commit is for.

[![Sequence diagram of a cross-shard transfer: the coordinator prepares holds on both shards, records the decision, then commits both legs](/images/stratadb/two-phase-commit.svg)](/images/stratadb/two-phase-commit.svg)

1. **Prepare.** The coordinator asks both shards to check their side and put a **hold** on it. Alice's held debit counts as already spent, so she cannot double-spend it while the transfer is in flight. Once a shard says yes, it has promised it can commit later.
2. **Decide.** The coordinator writes "commit" or "abort" into its own SQLite exactly once, before telling anyone.
3. **Finish.** Both shards turn their hold into a ledger entry, or drop it.

Two-phase commit has a reputation for getting stuck when someone crashes at the wrong moment. stratadb handles that with two independent recovery paths. The coordinator's alarm keeps repeating the next step until the transfer is finished. On top of that, each shard's alarm asks the coordinator about any hold that has waited too long, and applies the answer. A decided transfer is never abandoned.

Every message is idempotent, and so is the whole thing from the outside. The `Idempotency-Key` becomes the transfer id. Send the same request ten times and you get one transfer and nine polite replays with `Idempotent-Replayed: true`.

### The bug that would have destroyed $40

I was proud of that design. Every test passed: hundreds of them, including crash matrices that kill the coordinator after every single durable step.

Then I had the code independently reviewed, with one brief: find a way to break it. The review found this:

[![Timeline of the reused transfer id bug: a hold left over from an aborted attempt gets committed by a later attempt, taking 40 from Alice](/images/stratadb/ghost-hold.svg)](/images/stratadb/ghost-hold.svg)

Transfer ids can be reused after an abort, on purpose: a refused transfer changed nothing, so the client should be able to try again. Now picture this:

1. Attempt 1 sends 40 from Alice to an account that does not exist. It aborts. Correct.
2. A slow prepare message from attempt 1 arrives at Alice's shard **after** the abort and leaves a hold of -40 behind.
3. The client reuses the same id for a completely different transfer. Attempt 2 decides to commit.
4. Later, Alice's shard notices its old hold and asks, "is this transfer committed?" The coordinator says yes, because it is, just not that one.

Alice loses 40. Nobody gets it. The ledger no longer sums to zero.

The fix is to give every attempt a number and make it part of every hold. A shard now commits a hold only if the counterparty, the amount **and** the attempt all match:

```ts
function isHoldFor(hold: Hold, leg: TransferLeg): boolean {
  return sameLeg(hold, leg) && hold.attempt === leg.attempt
}
```

The coordinator now answers "abort" for anything that is not part of the current attempt. The regression test reproduces the exact scenario. Before the fix it ends with Alice at 60. After the fix she stays at 100.

The lesson I keep re-learning: tests prove the scenarios you thought of. Reviews find the ones you did not.

## Backups the application cannot forget to write

Every shard keeps a change log, and the application code never writes to it. SQLite does:

```ts
`CREATE TRIGGER ${table}_log_insert AFTER INSERT ON ${table} BEGIN ${put} END`,
`CREATE TRIGGER ${table}_log_update AFTER UPDATE ON ${table} BEGIN ${put} END`,
`CREATE TRIGGER ${table}_log_delete AFTER DELETE ON ${table} BEGIN ${del} END`,
```

[![Backup pipeline: SQLite triggers write a gap-free change log, which ships to R2 alongside snapshots, and restores rebuild a new shard](/images/stratadb/backup.svg)](/images/stratadb/backup.svg)

Triggers run inside the same transaction as the change. Nothing can change data without being logged, and a rolled-back transaction leaves no trace. Each record gets a gap-free log sequence number.

About a second after each write, the shard's alarm ships new log records to R2. Every 50,000 changes (at most once an hour) it also takes a snapshot, while writes keep flowing. To restore, stratadb loads the newest snapshot before your target and replays the log on top, checking that no sequence number is missing. You can target any LSN or any wall-clock time.

Restores always go into a **new, empty shard** and never touch the original. You compare digests, then decide what to do. I did build an in-place "rewind this shard" button at one point. Then I worked out everything it would quietly break (slot ownership, the log in R2, the cache) and deleted it. Some features are best appreciated from a distance.

## How I try to break it

Correctness claims are only as good as the tests that try to break them. The suite has 533 tests, and every one runs inside `workerd`, the actual Workers runtime, against real SQLite Durable Objects, KV, R2 and the Cache API. No mocks pretending to be a database.

My favorite parts:

- **Crash matrices.** Kill the coordinator after each durable step of two-phase commit, and the Directory after each step of a slot move, then check that recovery always ends in a correct state.
- **A chaos proxy.** Wraps the connections between objects and drops requests, drops replies, duplicates messages and fakes overload and evictions.
- **A linearizability checker.** Records concurrent histories of reads and writes on one key and searches for a legal ordering (the Wing and Gong algorithm). If none exists, the test fails with the history.
- **A cluster audit.** `GET /admin/audit?deep=true` checks that money is conserved across all shards, that every transfer is whole on both sides, and that every slot has exactly one owner.

## Using it

The whole quickstart is this:

```bash
npm ci
cp .dev.vars.example .dev.vars
npm run dev
```

Then:

```bash
export URL=http://localhost:8787 TOKEN=local-dev-token

curl -X PUT "$URL/ledger/accounts/bank"  -H "Authorization: Bearer $TOKEN" -d '{"kind":"system"}'
curl -X PUT "$URL/ledger/accounts/alice" -H "Authorization: Bearer $TOKEN" -d '{"kind":"user"}'

curl -X POST "$URL/ledger/transfers" -H "Authorization: Bearer $TOKEN" \
  -H 'Idempotency-Key: deposit-0001' \
  -d '{"fromAccount":"bank","toAccount":"alice","amount":10000}'

curl "$URL/ledger/accounts/alice" -H "Authorization: Bearer $TOKEN"
# {"accountId":"alice","kind":"user","balance":10000,"version":1}
```

Money enters as a transfer from a "system" account, which is allowed to go negative. That is how the books balance: the sum of every account on every shard is always exactly zero, and the audit checks it.

Two separate tokens guard the front door. `API_TOKEN` is for applications. `ADMIN_TOKEN` is for the routes that can reshard, reconfigure or restore the cluster. Neither opens the other's routes, so an application never holds a credential that can rearrange the database underneath itself.

## How ember builds it

stratadb is built and deployed by [Ember](/posts/ember-one-job-one-machine), my CI system that gives every GitHub Actions job its own Cloudflare Container. It is Cloudflare all the way down, and I am fine with that.

[![The stratadb pipeline: CI on ember runs npm run check, then the deploy workflow checks again, waits for approval, deploys and smoke tests](/images/stratadb/pipeline.svg)](/images/stratadb/pipeline.svg)

Every pull request runs `npm run check` on a fresh Ember machine: type checks, formatting and all 533 tests inside `workerd`. Merging to `main` runs it again, then waits for me to approve the `production` environment. Then a deploy script uploads the Worker along with both tokens in one `wrangler deploy`, and a read-only smoke test checks health, auth, the shard map and the backups.

There is one rule I am strict about: pull requests from forks never run on Ember, because Ember machines carry the production deploy's secrets. Those run on GitHub's own runners.

### The deploy that never started

The best bug in this project was not in stratadb at all.

One evening, a stratadb deploy sat in "queued" for sixteen minutes. Ember's logs showed it had registered a runner for the job and then simply gone quiet. No error. No container. Then, fifteen minutes later: `outcome: gave_up, attempts: 1`.

[![Timeline of the Ember hang: one container call never returned and used up the whole provisioning window, versus the fixed behaviour with a timeout and a clean retry](/images/stratadb/ember-hang.svg)](/images/stratadb/ember-hang.svg)

A single container call during start-up had never returned. Without a timeout, it held Ember's alarm handler until Cloudflare killed it at the 15-minute wall-clock limit. That one hung attempt used up the entire provisioning window, so the four retries Ember was supposed to make never happened.

The fix was a 2-minute timeout on every container call during start-up, plus cleaning up properly between attempts: destroy the half-started container, remove its single-use runner registration, and back off before trying again. Writing the tests for it caught a second bug. The retry delay was measured from when the attempt started, so after a slow failure the backoff had already expired and the retry fired immediately.

So the database found a bug in the system that builds the database. I will take that as a sign the project is working.

## What I learned

- **Durable Objects make distributed systems feel local.** One thread per object and SQLite transactions mean each piece is simple. The hard part is only ever the space between them.
- **Write it down before you do it.** Every state machine in stratadb (slot moves, transfers, backups) persists a step before acting on it, and makes every step safe to repeat. That pattern made crash recovery almost boring.
- **Prefer unavailable to inconsistent.** A 503 for half a second is a retry. Two shards accepting writes for the same key is a very long weekend.
- **Immutability is a cheat code.** Versioned values made the cache, snapshots and conditional writes nearly free.
- **Get your code reviewed by someone trying to break it.** 533 passing tests did not find the $40 bug. One adversarial read did.

The code is at [github.com/wonbyte/stratadb](https://github.com/wonbyte/stratadb). The README has the full API, every diagram and the design decisions table. If you find a way to make the ledger stop summing to zero, I would genuinely love to hear about it.
