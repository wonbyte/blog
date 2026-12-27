---
title: 'Ember: I taught Cloudflare to run my GitHub Actions'
date: 2026-11-30
tags: ['cloudflare', 'github-actions', 'ci', 'durable-objects']
description: 'One webhook, one Durable Object, one microVM per job, and nothing running in between. How I built ephemeral CI runners on Cloudflare Containers.'
ogImage: '/images/ember/og.png'
updated: 2026-12-27
---

Here is the entire user manual for the thing I built:

```yaml
jobs:
  test:
    runs-on: ember # instead of ubuntu-latest
```

That is it. Change one line, and the job runs on a machine in my own Cloudflare account that did not exist ten seconds ago and will not exist ten seconds after it finishes.

I call it Ember. It glows when there is work and goes dark when there is not.

(Yes, Ember is TypeScript, not Rust. The borrow checker has been notified and is disappointed.)

## The problem

CI has two classic options, and I do not love either.

**Option one: GitHub-hosted runners.** Zero effort, which is the right amount of effort. But you pay per minute, rounded up, on machines you do not choose, and the bill grows with every matrix dimension you add at 1am because "it would be nice to test on that too".

**Option two: self-hosted runners.** Your hardware, your rules, your problem. Now you own a server that is on all day so it can be useful for a small slice of it. You patch it. You monitor it. And because jobs share its disk, last Tuesday's leftover build cache becomes this Thursday's mystery failure.

[![One day of CI: a self-hosted VM is on for 24 hours and busy for under 3, while Ember only has a machine while a job runs](/images/ember/problem.svg)](/images/ember/problem.svg)

That gray bar is the bit that bothered me. It is money and attention spent on a computer waiting for something to do.

What I actually wanted was the third thing: the convenience of hosted runners, on infrastructure I control, where a machine exists only for the length of one job. No fleet. No autoscaler to babysit. No idle anything.

Cloudflare Containers turned out to be shaped exactly like that wish.

## The idea in one picture

[![Ember architecture: GitHub sends a webhook to a Cloudflare Worker, which hands the job to a per-job Durable Object that starts a container](/images/ember/architecture.svg)](/images/ember/architecture.svg)

Three Cloudflare building blocks do all the work:

- A **Worker** is the front door. GitHub knocks on it every time a job is queued.
- A **Durable Object** is a tiny single-threaded object with its own storage and its own alarm clock. Ember creates one per job. Think of it as that job's personal supervisor.
- A **Container** is a Docker image running in its own microVM, owned by that supervisor. It runs the real GitHub Actions runner.

My favorite property of this design is what is missing. There is no control plane. No process sits in a loop polling for work. When no jobs are queued, Ember is not "idle". It is not running at all.

## Life of one job

[![Sequence diagram of one job, from webhook to cleanup](/images/ember/lifecycle.svg)](/images/ember/lifecycle.svg)

Eleven steps, most of them boring in the good way. Four are worth slowing down for.

### Step 2: is this really GitHub?

The webhook URL is public. Anyone on the internet can POST to it, and a successful POST starts a machine that I pay for. So before anything else happens, the Worker checks GitHub's signature on the request:

```ts
const key = await crypto.subtle.importKey(
  'raw',
  encoder.encode(secret),
  { name: 'HMAC', hash: 'SHA-256' },
  false,
  ['verify'],
)
// subtle.verify compares in constant time, unlike ===
return crypto.subtle.verify('HMAC', key, signatureBytes, encoder.encode(body))
```

No valid signature, no container. This is the lock on the door to my Cloudflare bill, so it is the first thing I wrote tests for.

### Step 3: save first, work later

The Worker does not start anything. It hands the job to its Durable Object, which writes it to storage, sets an alarm for "right now", and returns. GitHub gets its `202` back in milliseconds.

The slow, failure-prone part (calling GitHub's API, booting a machine) happens in the alarm handler, where it can fail and be retried without anyone holding a connection open. If the whole thing crashes one line later, the job is already on disk and the alarm still fires.

### Step 5: a runner you can only use once

GitHub has an API that feels like it was made for this: the **just-in-time runner**. One call registers a runner and hands back a blob of config. A runner started with that blob accepts exactly one job and then unregisters itself.

No long-lived registration token ever lands on the machine. The only secret inside the container is good for one job, and that job is the one already running there.

### Step 6: one job, one microVM

```ts
container.start({
  image,
  instance: state.instance, // picked by the label: ember-standard-4
  enableInternet: true,
  env: { ACTIONS_RUNNER_INPUT_JITCONFIG: jitConfig },
})
await container.setInactivityTimeout(config.maxJobMs)
```

The machine size comes straight from the label. `runs-on: ember` gets the default. `runs-on: ember-standard-4` gets 4 vCPUs. `runs-on: ember-docker` gets an image with a Docker daemon inside, for jobs that build images or need service containers.

When the runner exits, the container stops and its disk is gone. The next job could not find this one's leftovers if it tried.

## The part that took the most thought

Starting a container is the easy 20%. The other 80% is everything that can go wrong around it, and it all lives in one small state machine.

[![State machine of the Runner object: queued, waiting, provisioning, running, finished](/images/ember/states.svg)](/images/ember/states.svg)

A partial list of things I did not expect to care about, in the order they humbled me:

- **GitHub gives a job to any matching runner, not "its" runner.** Queue two jobs and runner A may happily take job B. So when a job finishes, Ember cleans up the runner that actually ran it, not the one named after it.
- **Webhooks arrive late, twice, or out of order.** A finished job leaves a 24-hour tombstone, so a repeated "queued" event does not boot a machine with nothing to do.
- **Containers sometimes die before doing anything.** If the machine exits and GitHub still lists its runner as registered, it never ran a job. Ember starts over, up to five times, backing off each time.
- **Idle is suspicious.** A runner that has not been given a job after five minutes is probably surplus, usually because its job was cancelled. Ember asks GitHub whether it is busy before pulling the plug.
- **Everything needs a hard stop.** Maximum job length, maximum time in the queue, and an absolute lifetime limit on top. No failure mode gets to keep a loop or a machine alive forever.

Because every transition is driven by a durable alarm instead of in-memory state, deploying a new version in the middle of a job is a non-event. The object wakes up, reads where it was, and carries on.

## Two safety nets

[![Two safety nets: a concurrency limit and a reconciliation sweep](/images/ember/safety-nets.svg)](/images/ember/safety-nets.svg)

**A ceiling on the bill.** One machine per job is lovely until a 500-job matrix asks for 500 machines. A single Coordinator object hands out a fixed number of slots, 20 by default. Extra jobs wait in line, first come, first served, and the next one starts the instant a slot frees up. Worst case, my bill is "limit times machine size", not "whatever the YAML asked for".

**A sweep for lost webhooks.** GitHub sends each webhook once and does not retry. Usually once is enough. Occasionally once is zero. So every five minutes a cron trigger asks GitHub what is actually queued and starts a runner for anything that has none. Launching is idempotent, so asking twice costs nothing.

## This blog was deployed by it

When I wrote this post, every page on this blog got here on an Ember runner. The blog is a static Astro site served by a Cloudflare Worker, and its whole deploy pipeline was one workflow (trimmed slightly):

```yaml
name: Deploy to Cloudflare
on:
  push:
    branches: [main]
jobs:
  deploy:
    runs-on: ember
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 26
          cache: npm
      - run: npm ci
      - run: npm run lint
      - run: npm run build
      - run: npx wrangler deploy
        env:
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
```

I pushed a post to `main`. GitHub queued the job and sent the webhook. A few seconds later a fresh machine picked it up, installed Node, linted, built the site, uploaded it, and was deleted. A typical run took about 40 seconds, and the slowest step was `npm ci`.

Two things I liked about this:

- **Nothing in the workflow knows about Ember except one line.** The runner image does not even ship Node; `actions/setup-node` installs it, exactly as it would on a GitHub-hosted runner.
- **The escape hatch is the same line.** If Ember is ever broken, I change `ember` back to `ubuntu-latest`, push, and deal with it later.

**Update, December 2026:** I got to use that escape hatch. In mid-December Ember stopped picking up jobs: a deploy sat in the queue and never started. I changed that one line to `ubuntu-latest`, pushed, and the site deployed on GitHub's own runners a couple of minutes later. The blog has deployed that way since. Nothing else in the workflow changed.

## What it costs

Containers bill per second for what a job uses. At Cloudflare's published rates, a 10-minute job on the default 1 vCPU / 6 GiB machine comes to roughly two cents.

Between jobs there are no machines, so the only standing cost is the $5 a month Workers plan. The gray bar is gone.

I've since taken the code down, but if you have opinions about my state machine, I still want to hear them.
