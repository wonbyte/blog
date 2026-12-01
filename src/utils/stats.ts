import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'

const dir: string = join('src', 'data', 'posts')
const files: string[] = readdirSync(dir).filter((f) => f.endsWith('.md') || f.endsWith('.mdx'))

let drafts: number = 0
let published: number = 0
const tags: Map<string, number> = new Map()

files.forEach((f) => {
  const content: string = readFileSync(join(dir, f), 'utf-8')
  const isDraft: boolean = /^draft:\s*true/m.test(content)
  isDraft ? drafts++ : published++

  const tagMatch: RegExpMatchArray | null = content.match(/^tags:\s*\[([^\]]*)\]/m)
  if (tagMatch) {
    tagMatch[1]
      .split(',')
      .map((t) => t.trim().replace(/["']/g, ''))
      .filter(Boolean)
      .forEach((t) => tags.set(t, (tags.get(t) || 0) + 1))
  }
})

console.log(`Posts:     ${files.length} total, ${published} published, ${drafts} drafts`)
console.log(`Tags:      ${tags.size} unique\n`)

const sorted: [string, number][] = [...tags.entries()].sort((a, b) => b[1] - a[1])
sorted.forEach(([tag, count]) => console.log(`  ${tag} (${count})`))
