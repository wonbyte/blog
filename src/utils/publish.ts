import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'

const args: string[] = process.argv.slice(2)
const slug: string | undefined = args[0]

if (!slug) {
  console.error('Usage: npm run publish my-post-slug')
  process.exit(1)
}

const file: string = slug.endsWith('.md') ? slug : slug + '.md'
const path: string = join('src', 'data', 'posts', file)

try {
  let content: string = readFileSync(path, 'utf-8')

  if (!/^draft:\s*true/m.test(content)) {
    console.log('Post is already published.')
    process.exit(0)
  }

  content = content.replace(/^draft:\s*true\s*\n/m, '')
  writeFileSync(path, content)
  console.log(`Published: ${path}`)
} catch {
  console.error(`Post not found: ${path}`)
  process.exit(1)
}
