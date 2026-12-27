import { defineConfig } from 'astro/config'
import mdx from '@astrojs/mdx'
import sitemap from '@astrojs/sitemap'
import tailwindcss from '@tailwindcss/vite'
import { satteri } from '@astrojs/markdown-satteri'
import {
  transformerNotationDiff,
  transformerNotationHighlight,
  transformerMetaHighlight,
} from '@shikijs/transformers'

export default defineConfig({
  site: 'https://wonbyte.dev',
  prefetch: { prefetchAll: true },
  markdown: {
    shikiConfig: {
      theme: 'one-dark-pro',
      transformers: [
        transformerNotationDiff(),
        transformerNotationHighlight(),
        transformerMetaHighlight(),
      ],
    },
    processor: satteri(),
  },
  build: { format: 'file' },
  vite: { plugins: [tailwindcss()] },
  integrations: [mdx(), sitemap()],
})
