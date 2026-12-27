import { writeFileSync, existsSync } from 'fs'
import { join } from 'path'

const args: string[] = process.argv.slice(2)
const title: string = args.join(' ')

if (!title) {
  console.error('Usage: npm run new "Your Post Title"')
  process.exit(1)
}

const slug: string = title
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-|-$/g, '')

const date: string = new Date().toISOString().slice(0, 10)
const path: string = join('src', 'data', 'posts', slug + '.md')

if (existsSync(path)) {
  console.error(`Post already exists: ${path}`)
  process.exit(1)
}

const content: string = `---
title: "${title}"
date: ${date}
tags: []
description: ""
draft: true
---

`

writeFileSync(path, content)
console.log(`Created draft: ${path}`)
console.log(`URL will be:   /posts/${slug}`)
