import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'

const dir: string = join('src', 'data', 'posts')
const files: string[] = readdirSync(dir).filter((f) => f.endsWith('.md') || f.endsWith('.mdx'))

const drafts: string[] = files.filter((f) => {
  const content: string = readFileSync(join(dir, f), 'utf-8')
  return /^draft:\s*true/m.test(content)
})

if (drafts.length === 0) {
  console.log('No drafts found.')
} else {
  console.log(`${drafts.length} draft(s):\n`)
  drafts.forEach((f) => console.log(`  ${f}`))
}
