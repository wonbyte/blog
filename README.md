# Byte Sized

The blog served at <https://wonbyte.dev>.

It is built with [Astro](https://astro.build), which turns the files in this
repository into plain HTML pages. Those pages are hosted on Cloudflare. There
is no server-side code: the whole site is static files.

## Requirements

- [Node.js](https://nodejs.org) 26 or newer (npm comes with it).

## Run it locally

```sh
npm install      # first time only: download the packages the site needs
npm run dev      # start a local copy at http://localhost:4321
```

The page in your browser updates as you save files. Stop with `Ctrl+C`.
Drafts are visible in `npm run dev` but never in the built site.

To see the site exactly as it will be published:

```sh
npm run build    # build the site into ./dist and index it for search
npm run preview  # serve ./dist at http://localhost:4321
```

**Search only works after a build.** The search index is created by
`npm run build`, which also copies it into `public/pagefind` so that
`npm run dev` can use it. In dev mode the index is as old as your last build.

## Add a post

1. Create a draft:

   ```sh
   npm run new "Why I Love the Borrow Checker"
   ```

   This creates `src/data/posts/why-i-love-the-borrow-checker.md`. The file
   name is the address: it will be published at
   `/posts/why-i-love-the-borrow-checker`.

2. Open the file. The block between the `---` lines (the "frontmatter")
   describes the post; write the post itself below it in
   [Markdown](https://www.markdownguide.org/basic-syntax/).

   ```md
   ---
   title: 'Why I Love the Borrow Checker'
   date: 2026-11-30
   tags: ['rust', 'ownership']
   description: 'One sentence shown in search results and the RSS feed.'
   draft: true
   ---

   The text of the post starts here.
   ```

3. Preview it with `npm run dev`.

4. Publish it: `npm run publish why-i-love-the-borrow-checker` (this removes
   the `draft: true` line), then commit and push to `main`.

### Frontmatter fields

| Field         | Required | Meaning                                                         |
| ------------- | -------- | --------------------------------------------------------------- |
| `title`       | yes      | The post's heading                                              |
| `date`        | yes      | Publication date, `YYYY-MM-DD`. Note: `date`, not `pubDate`     |
| `tags`        | yes      | A list, e.g. `['rust']`. May be empty: `[]`                     |
| `description` | no       | One-sentence summary                                            |
| `draft`       | no       | `true` hides the post from the published site                   |
| `updated`     | no       | Date of a later revision; shown as "updated ..."                |
| `cover`       | no       | Path of a cover image, e.g. `/images/cover.png` (in `public`)   |
| `ogImage`     | no       | Link-preview image for social sites, a 1200x630 PNG in `public` |
| `series`      | no       | Groups posts: `{ name: 'Async Rust', order: 1 }`                |

If a required field is missing or has the wrong type, `npm run build` stops
with an error naming the file and the field.

### Code blocks

Code blocks get syntax highlighting, a language label and a copy button
automatically. Lines can be marked with comments inside the block:

- `// [!code highlight]` highlights the line
- `// [!code ++]` / `// [!code --]` mark it as added / removed

## Helper scripts

| Command                  | What it does                                         |
| ------------------------ | ---------------------------------------------------- |
| `npm run new "Title"`    | Create a new draft post                              |
| `npm run drafts`         | List posts that are still drafts                     |
| `npm run publish <name>` | Remove `draft: true` from a post                     |
| `npm run stats`          | Count posts, drafts and tags                         |
| `npm run lint`           | Check the code for mistakes (ESLint)                 |
| `npm run format`         | Reformat all files consistently (Prettier)           |
| `npm run clean`          | Delete build output (`dist`, `.astro`, search index) |
| `npm run deploy`         | Build, then upload to Cloudflare (see below)         |

The first four are small TypeScript files in `src/utils/`; Node 26 runs
TypeScript directly, so there is no compile step.

## How deploys work

The site runs as a Cloudflare Worker named `byte-sized` that only serves the files
in `./dist`. The settings are in `wrangler.jsonc`:

- `html_handling: auto-trailing-slash` -- Astro builds pages as files such as
  `dist/tags.html`; this setting serves them at `/tags` (no `.html`).
- `not_found_handling: 404-page` -- unknown addresses get `dist/404.html`
  with a 404 status.
- `routes` -- connects the
  Worker to `wonbyte.dev`.

### Automatic (normal)

Every push to `main` runs `.github/workflows/deploy.yml`: install, lint,
build, `wrangler deploy`. If lint or the build fails, nothing is deployed and
the live site stays as it was.

The job does not run on GitHub's own machines. It runs on
[Ember](https://github.com/wonbyte/ember) (`runs-on: ember`): a Worker on our
Cloudflare account that starts a fresh, throwaway machine for each job. For
that to work, Ember must be deployed and its GitHub App must be installed on
this repository. If a run sits at "Queued" and never starts, Ember is the
place to look (see the Troubleshooting section of its README). To fall back
to GitHub's machines, change `runs-on: ember` to `runs-on: ubuntu-latest`.

Pull requests are checked too. `.github/workflows/ci.yml` runs lint, a
formatting check and the build on every pull request to `main`, without
deploying. Pull requests from this repository's own branches run on Ember;
pull requests from forks run on GitHub's machines, so outside code never runs
on our Cloudflare account. To stop a failing pull request from being merged,
mark the "check" job as required in GitHub: Settings -> Branches -> branch
protection for `main`.

The deploy job uses the GitHub environment `production` (GitHub: Settings ->
Environments), which only allows deployments from `main`. It needs two
**environment secrets** on `production`:

- `CLOUDFLARE_API_TOKEN` -- a Cloudflare API token allowed to deploy Workers
- `CLOUDFLARE_ACCOUNT_ID` -- the Cloudflare account ID

They are environment secrets rather than repository secrets on purpose: a
repository secret can be read by a workflow on any branch, while these are
only given to the deploy job running from `main`.

Never put the token in a file in this repository.

### Manual

```sh
npx wrangler login   # once per computer; opens the browser
npm run deploy
```

## Where things are

| Path                                   | What it is                                      |
| -------------------------------------- | ----------------------------------------------- |
| `src/data/posts/`                      | The posts, one Markdown file each               |
| `src/config.ts`                        | Site title, tagline, navigation links           |
| `src/content.config.ts`                | The list of fields a post may have              |
| `src/layouts/BaseLayout.astro`         | Shared page shell (`<head>`, footer, theme)     |
| `src/components/`                      | Reusable pieces: nav, theme toggle, copy button |
| `src/pages/index.astro`                | Home page                                       |
| `src/pages/posts/[...slug].astro`      | Template for every post page                    |
| `src/pages/tags/`, `archive`, `search` | Tag list, per-tag pages, archive, search        |
| `src/pages/rss.xml.ts`                 | RSS feed at `/rss.xml`                          |
| `src/styles/global.css`                | Styling (Tailwind CSS v4 plus custom rules)     |
| `src/utils/`                           | Shared helpers and the helper scripts           |
| `public/`                              | Files copied to the site as-is                  |
| `astro.config.mjs`                     | Astro settings                                  |
| `wrangler.jsonc`                       | Cloudflare deployment settings                  |
