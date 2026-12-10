---
title: 'I Built a GitHub on Cloudflare, and Then It Started Deploying Itself'
date: 2026-12-10
tags: ['cloudflare', 'workers', 'git', 'typescript', 'stratadb', 'durable-objects']
description: "ore is a full git forge with no servers. Here's how it works, how stratadb holds it together, and why it now ships its own code."
---

There's a moment in every side project when you stop and ask yourself what
you're doing.

For me it came on day three. I was reading git's `receive-pack` wire format
at midnight in a tmux pane, a Neovim buffer open beside it, and I said out
loud to nobody: "I am building GitHub. On Workers. With no servers."

Then I kept going, because it was working.

That project is **ore**. It lives at
[git.wonbyte.dev](https://git.wonbyte.dev), and as of this week its own
source is public on itself at
[git.wonbyte.dev/greg/ore](https://git.wonbyte.dev/greg/ore). Every commit
you see there was tested and deployed by ore's own CI, running on ore,
deploying ore.

Yes, it's turtles. I'll explain the turtles.

---

## What ore is

ore is a git forge. Think GitHub or GitLab: you push code, open pull
requests, review diffs line by line, file issues, and let CI test and
deploy every commit.

The full list is long enough to be embarrassing:

- **Code:** syntax highlighting, blame, history, code search, Git LFS,
  forks, mirrors, and in-browser editing.
- **Pull requests:** review threads, one-click suggested changes,
  merge/squash/fast-forward, auto-merge, and a merge queue.
- **Guard rails:** branch rules, CODEOWNERS, required checks, and
  force-push protection.
- **Issues:** labels, milestones, project boards, reactions, @mentions,
  and timelines.
- **Community:** discussions, wikis, gists, stars, notifications, and
  releases.
- **Sign-in:** personal access tokens, passkeys, TOTP two-factor, and
  sign-in with GitHub.
- **Speed:** keyboard shortcuts everywhere and a `Cmd+K` command palette,
  because I live in a terminal and refuse to reach for a mouse.

The interesting part is what's _not_ there:

- No virtual machine.
- No Postgres.
- No Redis.
- No Kubernetes cluster quietly costing me money at 3 a.m.
- Nothing to patch.

ore is a handful of Cloudflare Workers. It scales to zero when nobody's
using it and serves every request from the edge near you.

```
  +--------------------------------------------------------------+
  |                     what you'd expect                        |
  |                                                              |
  |   load balancer -> app servers -> postgres -> redis -> NFS   |
  |                         \-> CI fleet -> artifact store       |
  +--------------------------------------------------------------+

  +--------------------------------------------------------------+
  |                        what ore is                           |
  |                                                              |
  |              a few Workers. that's the whole slide.          |
  +--------------------------------------------------------------+
```

---

## The 30-second architecture

Here's the whole system on one screen:

[![ore architecture: a git proxy, a JSON API and web UI, a RepoObject Durable Object per repository and a queue consumer in the ore Worker, talking to Cloudflare Artifacts, a Queue, stratadb, D1 and R2, with CI in a separate ore-ci Worker](/images/ore/architecture.svg)](/images/ore/architecture.svg)

Every primitive has one job:

| Piece          | Cloudflare primitive     | Its job                                                                  |
| -------------- | ------------------------ | ------------------------------------------------------------------------ |
| git proxy      | Worker                   | Checks who you are, enforces branch rules, streams git to Artifacts      |
| objects + refs | Artifacts                | A real git server I don't have to run, one repository per ore repository |
| the catalog    | **stratadb**             | Users, tokens, repos, PRs, issues, reviews... everything that isn't git  |
| per-repo brain | SQLite Durable Object    | Caches upstream tokens; durable outbox for push events; push lock        |
| events         | Queues                   | One message per accepted ref update                                      |
| CI             | Workflows + Sandbox + R2 | Runs `.ore/ci.json`, one container per step                              |
| big files      | R2                       | Git LFS objects and release assets                                       |
| search         | D1 (FTS)                 | Full-text index for issues, PRs and code                                 |

Two runtime dependencies in the whole main Worker: `effect` (for the UI)
and `@wonbyte/stratadb-client`. That's it. Everything else is me, the
platform, and a worrying amount of test code.

---

## Git over HTTP, without a git server

Cloudflare Artifacts is "versioned storage that speaks Git." It gives you
a smart-HTTP remote and a Workers binding. What it does _not_ give you:

- users
- permissions
- branch protection
- pull requests
- any opinion about who's allowed to push to `main`

So ore sits in front of it as a proxy. When you `git clone`, the request
hits ore, which:

1. checks your token;
2. works out your role on that repository;
3. grabs a short-lived Artifacts token from the repository's Durable
   Object;
4. streams the bytes straight through.

ore never buffers your packfile. The bytes flow straight through the
Worker, however big the repository is.

Pushes are where it gets fun.

[![Sequence diagram of a push: the proxy tees the body and reads only the command list, checks branch rules, streams the push to Artifacts, reverts a non-fast-forward on a protected branch with an empty packfile, and stores push events in the RepoObject, which delivers them to the Queue from an alarm](/images/ore/push.svg)](/images/ore/push.svg)

A few things in there made me grin when they worked:

**The `tee()` trick.** A push body is the list of ref updates, a flush
packet, then the packfile. ore splits the stream in two:

- one copy is read only as far as the end of the command list, then
  thrown away;
- the other goes upstream untouched.

So policy checks cost almost nothing, even on a huge push.

**Partial rejection.** Push five branches where one is protected, and ore
doesn't fail the whole push. It rewrites the command section to drop the
refused ref and streams your original packfile behind it. git prints this,
exactly like you'd expect:

```
 ! [remote rejected] main -> main (protected branch (main) requires admin access)
```

**Force-push protection after the fact.** Here's the catch: the proxy
can't know whether an update is a fast-forward until it has the new
commits, and those are inside the packfile it hasn't forwarded yet. So for
protected branches it flips the problem:

1. take the per-repo push lock;
2. let the push land;
3. walk the new tip's ancestry through Artifacts (up to 1,000 commits);
4. if it never meets the old tip, point the ref back with an **empty
   packfile** and rewrite git's status report.

Verify after apply. Revert with nothing. It feels illegal, and it works.

**The 1 MiB probe.** When a push is bigger than `http.postBuffer`, git
first sends a body of exactly `0000` to check auth, then sends the real
thing chunked. My first version rejected that probe as malformed, so every
push over 1 MiB failed. Ask me how I know.

---

## stratadb: the part that holds everything together

This is the bit I'm proudest of, because the catalog runs on another
project of mine.

[**stratadb**](https://github.com/wonbyte/stratadb) is a sharded,
transactional key-value database (with a double-entry ledger, because of
course) built on Workers and SQLite-backed Durable Objects. It's deployed
as its own service. ore talks to it over a **service binding**: a
Worker-to-Worker call that never touches the public internet.

Git objects live in Artifacts. _Everything else_ lives in stratadb:

- users, tokens, orgs and teams;
- repositories, permissions and branch rules;
- pull requests, reviews, threads and suggestions;
- issues, labels, milestones and reactions;
- CI runs and sealed secrets;
- stars, notifications, gists and wikis.

### Hash tags decide what can change together

stratadb borrows an idea from Redis Cluster. The part of a key inside
`{...}` is its **hash tag**, and keys with the same tag land on the same
shard. Same shard means one atomic transaction.

So the whole catalog is designed around one question: _what needs to
change together?_

```
{ore:user:greg}:profile          -+
{ore:user:greg}:pats              |  one shard: a user and
{ore:user:greg}:passkeys          |  everything they own
{ore:user:greg}:gists            -+

{ore:repo:greg/ore}:meta                         -+
{ore:repo:greg/ore}:<gen>:rules                   |
{ore:repo:greg/ore}:<gen>:numbers                 |  one shard: a repository,
{ore:repo:greg/ore}:<gen>:pull:188                |  its PRs, issues, reviews,
{ore:repo:greg/ore}:<gen>:pull:188:reviews        |  CI runs and secrets
{ore:repo:greg/ore}:<gen>:issue:42:comment:<id>   |
{ore:repo:greg/ore}:<gen>:ci-runs                -+

{ore:pat:<id>}                   <- its own shard: looked up straight
                                    from a token on every request
```

Opening a pull request means three writes in one commit:

1. bump the number counter;
2. write the PR record;
3. add it to the open-PR index.

That's atomic, because all three share `{ore:repo:greg/ore}`. If any of
them fails, none of them happened.

### Every write is compare-and-set

Every stratadb value has a version. ore reads, computes the new value,
and commits _only if nothing changed underneath it_:

[![Flow diagram: read keys with their versions, compute the new state in plain TypeScript, commit if the versions still match, otherwise back off for a random, growing delay and read again](/images/ore/cas.svg)](/images/ore/cas.svg)

There are no locks to forget and no "last writer wins" surprises. Two
people merging at the same moment get a clean conflict instead of a
corrupted record.

Retries are safe too. stratadb takes an **idempotency key**, so if a
commit times out and ore doesn't know whether it landed, it resends the
_identical_ request. stratadb replays the original answer instead of
applying it twice.

### The generation trick

Here's one that saved me from a nasty bug. Every repository gets a random
**generation id** at creation, and all its data is keyed under it:

```
{ore:repo:greg/hello}:7f3a...:rules        <- the hello you deleted
{ore:repo:greg/hello}:c91e...:rules        <- the hello you just made
```

Delete a repo and create one with the same name, and the new one starts
truly empty. That holds even if a crash left old records behind, or a
late queue message shows up for the old one. Old collaborators don't
quietly get access to the new repo.

It also made rename and transfer almost free: records never move. The
new name is just an alias pointing at the repository's home slot.

### Living within the limits

stratadb has honest limits:

- 64 KiB per value;
- 64 reads and 16 writes per transaction.

Designing inside them was half the fun. It's why:

- reactions cap at 240 per record;
- a timeline keeps its newest 200 entries and trims until it fits;
- moving an issue between repos (two shards, so no single transaction) is
  a careful dance: freeze the source, copy the comments 15 at a time,
  commit the move, then unfreeze. It also survives a crash at any step.

Constraints make good architecture. Who knew. (Everyone. Everyone knew.)

---

## CI: Workflows, containers, and a lot of stubbornness

ore runs CI on Cloudflare too. You commit a `.ore/ci.json`:

```json
{
  "steps": [
    { "name": "install", "run": "npm ci", "cache": ["package-lock.json"] },
    { "name": "check", "run": "npm run check", "needs": ["install"] },
    { "name": "e2e", "run": "scripts/e2e.sh", "needs": ["install"] },
    {
      "name": "deploy",
      "run": "scripts/deploy.sh production",
      "needs": ["check", "e2e"],
      "on": { "branches": ["main"] },
      "secrets": ["CLOUDFLARE_API_TOKEN"]
    }
  ]
}
```

Every push becomes a queue message. The consumer starts **one Workflow
instance per commit**, and each step runs in its own Sandbox container:

[![CI flow: a push goes through the Queue to the consumer, which reads .ore/ci.json at that commit and starts one Workflow instance; install runs first, check and e2e run in parallel from its workspace snapshot in R2, then deploy runs and the status lands on the commit and the PR](/images/ore/ci.svg)](/images/ore/ci.svg)

Some details I like:

- **Run ids are hashes**, so the same commit never runs twice by accident.
  The steps are part of the hash too, so `main` still runs its deploy
  step for a commit that already passed on a topic branch.
- **Secrets are sealed** with AES-256-GCM, using keys derived with HKDF.
  A run's secrets are bound to the exact repo, commit and ref.
- **Secrets only reach admin-protected refs.** If a branch isn't locked to
  admins, a run on it gets no secrets at all. A random contributor can't
  write a step that prints your Cloudflare token.
- **Logs are redacted.** Secret values never show up in step output.

It wasn't all smooth. A step that printed more than about 300 KB of output
made the runtime hand back a stream that Workflows couldn't store, and the
run died with a lovely `WritableStream RPC stub was disposed`. The fix:
wrap every command so only the last 250 KB of output comes back.
Containers sometimes hung restoring a large workspace snapshot, so steps
now retry once, and some can run `"fresh": true` with no snapshot at all.

Distributed systems: where every bug report starts with "it worked the
second time."

---

## The turtles: ore deploys ore

Here's the loop I mentioned at the top. It's my favorite diagram in the
whole project:

[![The ore on ore loop: a push to main on GitHub is synced to greg/ore on ore, ore-ci tests it, the deploy step deploys git.wonbyte.dev, which is ore itself, and a mirror step pushes the result back to GitHub](/images/ore/turtles.svg)](/images/ore/turtles.svg)

1. I merge a PR on GitHub.
2. A tiny workflow pushes that commit to `greg/ore` on ore.
3. ore's CI picks it up: install, about 860 unit tests, a full end-to-end
   run that drives real `git` against a local stack, and an accessibility
   and layout audit across 68 pages at 3 screen sizes.
4. If everything's green, ore's deploy step **deploys a new version of
   ore**.
5. ore's mirror step pushes the result back to GitHub.

The first time I watched `ore-production` get deployed _by ore_, I just
sat there for a minute. I'm not sure there's a more satisfying thing to
watch in a terminal.

There's one rule I keep for my own sanity: CI can't redeploy the CI
Worker that's running it. That one still ships from GitHub. Sawing off the
branch you're sitting on is a classic for a reason.

---

## The web UI: Effect, rendered at the edge

The UI is built with [Effect UI](https://effect.website) (`effect/ui`),
which ships inside the `effect` package. It's an Elm-style architecture:

- a model;
- messages written as past-tense facts;
- a pure `update` function;
- a `view`;
- all I/O pushed out to commands and queries.

The Worker server-renders each page, so it arrives as real HTML that's
fast and readable before any JavaScript loads. The client then hydrates
it and takes over.

A few things I insisted on:

- **Keyboard first.** `g i` goes to issues, `j`/`k` move through lists,
  `/` searches, `?` shows every shortcut, and `Cmd+K` opens a command
  palette.
- **Accessible.** axe runs in CI across every page in light mode, dark
  mode and on a phone. A finding fails the build.
- **GitHub-flavored READMEs.** This week's fun: a README full of
  `<p align="center"><picture>...` tags used to render as raw HTML. Now
  ore turns safe HTML into Markdown and resolves relative links and
  images to files in the repo. It also honors GitHub's
  `#gh-dark-mode-only` trick, so logos swap with your theme.

---

## Things I'd tell you over a beer

- **Platform primitives compose beautifully** once you stop trying to
  make one of them do everything. Artifacts does git. stratadb does state.
  Durable Objects serialize per repository. Queues carry events.
  Workflows run long jobs. Each one stays boring, and boring is the goal.
- **Durable outboxes beat "fire and forget."** Early on, push events went
  out with `waitUntil` and could quietly vanish. Now the repo's Durable
  Object stores them _before_ acknowledging the push and delivers them
  from an alarm, retrying until they land.
- **Read the wire protocol.** Half of ore's best features came from
  actually reading what git sends, instead of guessing.
- **Tests are the product.** ore has roughly two lines of test code for
  every five lines of source, all running inside real `workerd`. That's
  why I can merge on a Tuesday night and sleep.

---

## Try it

- Browse ore's own code, on ore:
  [git.wonbyte.dev/greg/ore](https://git.wonbyte.dev/greg/ore)
- Or look at its two siblings, synced hourly from GitHub with their issues
  and PRs:
  [greg/stratadb](https://git.wonbyte.dev/greg/stratadb) and
  [greg/ember](https://git.wonbyte.dev/greg/ember)
  (ephemeral GitHub Actions runners on Cloudflare Containers).

No servers were harmed in the making of this forge.

Now if you'll excuse me, I have a PR to merge. ore will take it from
there.
