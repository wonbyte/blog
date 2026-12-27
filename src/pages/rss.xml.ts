import rss from '@astrojs/rss'
import type { APIContext } from 'astro'
import { siteConfig } from '../config'
import { getAllPosts } from '../utils/posts'

export async function GET(context: APIContext) {
  const posts = await getAllPosts()

  return rss({
    title: siteConfig.title,
    description: siteConfig.description,
    site: context.site!,
    // Posts are served without a trailing slash; keep feed links the same.
    trailingSlash: false,
    items: posts.map((post) => ({
      title: post.data.title,
      description: post.data.description || '',
      pubDate: post.data.date,
      link: '/posts/' + post.id,
    })),
  })
}
