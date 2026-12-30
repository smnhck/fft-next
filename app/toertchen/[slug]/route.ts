import { permanentRedirect, redirect } from 'next/navigation'
import { getCake } from '@/lib/api'
import { normalizeSlug } from '@/lib/slug'

function decode(slug: string): string {
  try {
    return decodeURIComponent(slug)
  } catch {
    return slug
  }
}

// Cake URLs of the previous website: /toertchen/{old slug}. A route handler
// (not a page) so that the redirect is sent as a real HTTP status code.
export async function GET(_request: Request, { params }: { params: { slug: string } }) {
  const cake = await getCake(normalizeSlug(decode(params.slug)))
  const category = cake?.categoriesCollection?.items?.[0]?.slug

  // Temporary, so that browsers don't cache it if Contentful is unavailable
  if (!cake || !category) redirect('/stoebern')

  permanentRedirect(`/stoebern/${category}/${cake.slug}`)
}
