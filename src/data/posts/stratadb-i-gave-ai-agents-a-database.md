---
title: 'stratadb: I gave AI agents a database, then tried to prove it was safe'
date: 2026-12-27
tags: ['cloudflare', 'durable-objects', 'databases', 'ai-agents', 'formal-methods']
description: 'Branches, approvals and a kill switch for AI agents, built on Workers and SQLite Durable Objects. Then a simulator, a model checker and a pile of proofs to find out where I was wrong.'
ogImage: '/images/stratadb-agents/og.png'
---

Here is an AI agent trying to change a price in my database:

```bash
curl -X PUT "$URL/kv/%7Bshop%7D:price:tea" \
  -H "Authorization: Bearer $AGENT" -d '{"price":4}'
```

And here is my database declining:

```json
{
  "error": "changeset_required",
  "retryable": false,
  "hint": "Nothing was written: writes under this prefix need review, so stage them as a change set (POST /changesets) and follow it."
}
```

Tea was 400 cents. The agent wanted 4. Somewhere in there is a unit conversion and a very bad afternoon.

A few weeks ago I wrote about [stratadb](/posts/stratadb-a-database-made-of-tiny-databases), the distributed database I built out of tiny SQLite files on Cloudflare. That post ended with 533 tests and an invitation to break it. Since then, two things happened. I made it something an AI agent can use directly. And I took up my own invitation.

## Why agents need a different database

They mostly do not. An agent wants what every program wants: read a key, write a key, move some money, do not lose anything.

What is different is everything around it. A normal program does the same thing every time, and I reviewed it before it shipped. An agent makes it up as it goes. It retries when it is confused. It acts on things it read on the internet. It is a very fast, very confident new hire, and somebody just handed it production.

So the question is not "can an agent talk to my database?" That part is easy. stratadb now has an [MCP](https://modelcontextprotocol.io) server with 42 tools, and connecting one takes a single command:

```bash
claude mcp add --transport http stratadb "$URL/mcp" \
  --header "Authorization: Bearer $AGENT"
```

The question is what happens on the day it gets something wrong.

## The new picture

[![stratadb architecture: agents, apps and an operator reach a Worker, which talks to Budget, Directory, Coordinator and Shard Durable Objects, with KV, the Cache API and R2](/images/stratadb-agents/architecture.svg)](/images/stratadb-agents/architecture.svg)

If you read the first post, most of this is familiar. A **Worker** routes, **Shards** own the data, a **Directory** owns the map, and **Coordinators** run anything that has to happen in more than one place.

The new piece is the **Budget**, one small Durable Object per client. It counts what that client writes and spends, keeps a log of what it did, and knows whether it is suspended.

There is one design rule I am happy with. An MCP tool cannot reach the data on its own. Every tool call becomes an ordinary request to an ordinary route, with the caller's own token. So there is no second, slightly different set of security checks for agents. There is one set, and everybody goes through it.

## Let it work, but not on the live data

The best way to let someone make changes safely is the one we already use for code. Give them a branch. Look at the diff. Merge it, or do not.

[![An agent branches a key prefix, writes on the branch, proposes it as a change set, and an operator approves it](/images/stratadb-agents/branch.svg)](/images/stratadb-agents/branch.svg)

First, I create a client that can only touch the shop's keys, and can only change prices through review:

```bash
curl -X POST "$URL/admin/clients" -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"shop-agent",
       "scope":{"keys":["{shop}:"],"ledger":"none"},
       "policy":{"requireChangesets":{"prefixes":["{shop}:price:"]}}}'
```

The agent makes a branch and works on it:

```bash
curl -X POST "$URL/branches" -H "Authorization: Bearer $AGENT" \
  -d '{"prefix":"{shop}:price:"}'
# {"id":"br_9d0962a6aab37c89f450d02d","status":"open", ...}

curl -X PUT "$URL/branches/$BRANCH/kv/%7Bshop%7D:price:tea" \
  -H "Authorization: Bearer $AGENT" -d '{"price":450}'
```

Read the key on the branch and you get 450. Read it anywhere else and it is still 400. The branch stores only what the agent changed, so making one is nearly free.

Then it proposes the branch, and I get something I can actually review:

```json
{
  "key": "{shop}:price:tea",
  "change": "updated",
  "version": 1,
  "current": { "preview": "{\"price\":400}" },
  "proposed": { "preview": "{\"price\":450}" },
  "fields": { "changes": [{ "path": "/price", "op": "changed" }] }
}
```

If I approve, all of its writes land as **one commit**. If anyone touched the tea price in the meantime, the version no longer matches, and nothing is written. That is the same compare-and-set from the first post, doing one more job. Versions keep paying rent.

A few more tools in the same spirit:

- **Dry runs.** Add `X-Stratadb-Dry-Run: true` and you get the answer the write would have given. It runs the real write code in a transaction, then rolls it back.
- **Budgets.** So many writes an hour, so much money a day.
- **Approvals.** A transfer over a limit holds the money and waits for a person.
- **Sagas.** A plan of up to 16 steps, each with its own undo. The server runs them all, or walks back the ones it did. If it cannot finish either way, it stops and tells you exactly which step it is unsure about.
- **Undo.** Put back what a client changed in the last five minutes.
- **Leases and queues**, so two agents do not do the same job twice.

And every error now carries a `retryable` flag and a `hint` in plain English. That turned out to be useful for agents, and frankly also for me.

## The kill switch

Sometimes you do not want to review anything. You want it to stop.

```bash
curl -X POST "$URL/admin/clients/shop-agent/suspend" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"reason":"it discovered discounts"}'
```

This is harder than it looks. Workers run in hundreds of locations, and each one caches things. If "suspended" is just a flag in a cache, some location will not hear about it for a few seconds, and an agent can do a lot in a few seconds.

Checking a central object on every write would fix that, and would make every write slower for the sake of a button I hope never to press.

[![A suspension travels from the operator through the Budget and the Directory to every shard before the operator gets an answer](/images/stratadb-agents/kill-switch.svg)](/images/stratadb-agents/kill-switch.svg)

So stratadb turns it around. The suspension is pushed to **every shard** before my request gets its answer. Each shard keeps the list in memory and checks it inside the write's own transaction. A stale Worker can forward whatever it likes. The shard is the one that says no.

```json
{ "suspended": true, "drained": true, "shards": { "shards": 8, "reached": 8, "pending": 0 } }
```

`drained: true` is a promise: no write from that client will land after this answer. (Reads can take up to ten seconds to stop. I decided I could live with that.) And a normal write pays no extra call for any of it.

It is the lesson from the stale shard map all over again. **Put the check where the data is**, and caches can be as wrong as they want.

## Now break it

That is a lot of new machinery, and every piece of it can crash halfway through. Last time, 533 passing tests did not find a bug that destroyed $40. So this time I wanted more than tests.

[![Four layers of checking: tests, simulation, model checking and proof, and what each one can see](/images/stratadb-agents/verification.svg)](/images/stratadb-agents/verification.svg)

### A simulator with a mean streak

There are 2,094 tests now. They still only cover the cases I thought of.

So I built a simulator, in the style FoundationDB made famous. It runs the whole database, the real code, from a single random number. That number decides everything: who writes what, which messages get lost, which objects get evicted mid-call, which alarms run late, and when the clock jumps. Then it checks the full history. Does the money add up? Does every slot have one owner? Did anything a client was promised go missing?

Because it all comes from one number, a failure is not a ghost story. It is a command:

```bash
npm run sim -- --from 42 --seeds 1
```

It runs 400 new worlds every night while I sleep, and it earned its keep quickly. One bug it found: promoting a restored backup starts by stopping the old shard. If the Directory was restarted at the wrong moment, nothing ever woke it up to finish. The old shard was off, the new one was not on, and that data would have sat there answering 503 until a person noticed. The fix was to set the alarm **before** the first step instead of after.

Write it down before you do it. I put that in the last post as something I had learned. Apparently I am still learning it.

### Asking every question at once

A simulator tries many orders of events. A model checker tries **all** of them.

I use [Spock](https://spock.leostera.dev) by [Leandro Ostera](https://github.com/leostera). You describe your protocol as a small state machine, say what must always be true, and it goes looking for the shortest way to make you wrong. stratadb has 31 of these specs now.

Here is my favorite thing one of them reproduces. In the first post, moving a slot meant freezing it, copying it, then switching over. I have since made that nicer: the copy happens **while the slot is still taking writes**, and only the last few changes need a freeze. Lovely. Except for this:

[![A page of the live copy arrives after the final copy and overwrites a newer value, unless fences refuse it](/images/stratadb-agents/late-page.svg)](/images/stratadb-agents/late-page.svg)

1. The live copy sends a page with the old tea price.
2. The Directory crashes. That message is still out there somewhere.
3. A customer-facing system writes the new price, and is told it is saved.
4. The Directory restarts, freezes the slot and copies the changes. The target is correct.
5. The old page finally shows up and overwrites the new price.

An acknowledged write, gone. No error anywhere. Every individual step did exactly what it should.

The fix is a **fence**: every step of a move takes a new number, every message carries its number, and a shard refuses anything lower than the highest it has seen. The late page arrives, shows an old ticket, and is turned away.

The bug lives on as a model called `late_live_page`, which is **expected to fail**. If it ever passes, my spec has stopped being able to see the problem, and the build tells me.

### From "I looked everywhere" to "it cannot happen"

A model checker has one weakness. It checks a small world completely: two moves, three writes, two faults. What about the third move? What about the thousandth?

That is where proofs come in, and Spock recently learned to do them. The idea is induction, straight out of school. Show that the starting state is fine. Show that if the state is fine, any single step leaves it fine. Then it is fine forever, for any number of steps.

This is the sort of thing you get to prove:

```rust
// At most one shard accepts writes for the slot.
fn one_owner(self) -> Bool {
    all x: Shard {
        all y: Shard {
            self.accepts(x) && self.accepts(y) ==> x == y
        }
    }
}
```

It sounds easy until you try. "Two shards never both own a slot" is true, but it is not enough to prove itself. You have to write down **why** it is true: what each shard knows at each step, which messages can still be in flight, what an old message can no longer do. For slot moves that took seventeen separate facts. Writing them was the best code review the protocol ever got.

Now there is a proof that a slot can move between two shards any number of times, with any number of writes and crashes, and never lose an acknowledged write or have two owners.

(So the borrow checker did call back. It just goes by a different name now.)

I want to be honest about what that does and does not mean:

- It proves the **design**, not the TypeScript. For leases, queues and idempotency keys I record runs of the real code and check them against the model. For the rest, the tests and the simulator are what tie the two together.
- It proves nothing bad happens. That something good **eventually** happens, like every move finishing, is still only checked in the small world.

### Rules for the boring mistakes

Not every bug is a fancy interleaving. Some are just someone logging a token.

For those there is [semguard](https://github.com/leostera/semguard), also by Leandro. It lets you write security rules as small queries over your code. stratadb has 68: every route authenticates first, dry runs never write, nothing logs a key, only safe calls are retried, and so on. Each rule comes with an example it must catch and one it must allow, because a rule that matches nothing looks exactly like a rule that passes.

## The bugs that were left

None of this made code review optional. Independent reviews **still** found things. My favorite: `undo` could delete the value it had just restored.

Large values live in R2, so undoing one makes a fresh copy. If the commit went through but its answer got lost, the retry was told "already done". Undo took that to mean its copy was not needed, and cleaned it up. The copy was very much needed. It was the value.

It is the same shape as the $40 bug, and the late page, and most of the others. Something happened, the answer got lost, and the code guessed. **"I did not hear back" is not "it did not happen."** If I could tattoo one sentence on a distributed system, it would be that one.

And just to keep me humble, the most recent release was blocked by a failing test for the kill switch. The test suspended an agent for 300 milliseconds and then made several requests to check that it was suspended. On a slow machine, those 300 milliseconds ran out first. The kill switch was working perfectly. The test had simply let the agent out early.

## Try it

It all runs on your machine, with no Cloudflare account:

```bash
git clone https://github.com/wonbyte/stratadb && cd stratadb
npm ci
npm run dev
```

Then, in another terminal, watch a few agents share a database, one of them misbehaving:

```bash
STRATADB_ADMIN_TOKEN=local-admin-token node scripts/playground.mjs
```

There is a TypeScript client too:

```bash
npm install @wonbyte/stratadb-client
```

## What I learned

- **Agents do not need a new database. They need an undo button, a budget and a supervisor.** Almost everything I built for them is something I would want for a person, too.
- **Put the check where the data is.** The shard map, the kill switch and the fences are all the same idea. The last one to touch the data gets to say no.
- **Keep your old bugs.** A model that is supposed to fail is worth as much as one that is supposed to pass.
- **Proving something is mostly explaining it.** The computer does the checking. The hard part is finally writing down why you believed it.
- **Every layer found something the others missed.** Tests, simulator, models, proofs, rules, reviews. I would love to tell you which one you can skip.

The code is at [github.com/wonbyte/stratadb](https://github.com/wonbyte/stratadb), and the specs are in [`specs/`](https://github.com/wonbyte/stratadb/tree/main/specs) if you want to read a proof over coffee. Last time I asked you to make the ledger stop summing to zero. The offer stands, and now you can send an agent to do it.
