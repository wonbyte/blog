import { getCollection } from 'astro:content'

export async function getAllPosts() {
  const posts = await getCollection('posts', ({ data }) =>
    import.meta.env.PROD ? !data.draft : true,
  )
  return posts.sort((a, b) => b.data.date.getTime() - a.data.date.getTime())
}
