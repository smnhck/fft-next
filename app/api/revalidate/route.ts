import { timingSafeEqual } from 'node:crypto'
import { revalidateTag } from 'next/cache'
import { NextResponse } from 'next/server'

// Contentful content type id → the cache tag used in lib/api.ts
const TAG_BY_CONTENT_TYPE: Record<string, string> = {
  cake: 'cakes',
  category: 'categories',
  testimonial: 'testimonials',
  staticPage: 'pages',
  stage: 'stage',
  imageBreak: 'imageBreak',
}

const ALL_TAGS = Object.values(TAG_BY_CONTENT_TYPE)

function isValidSecret(provided: string | null): boolean {
  const expected = process.env.CONTENTFUL_REVALIDATE_SECRET
  if (!expected || !provided) return false

  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export async function POST(request: Request) {
  if (!isValidSecret(request.headers.get('x-revalidate-secret'))) {
    return NextResponse.json({ message: 'Unauthorized' }, { status: 401 })
  }

  const body = await request.json().catch(() => null)
  const contentType = body?.sys?.contentType?.sys?.id

  // Unknown or missing content type: revalidate everything rather than
  // silently dropping the update.
  const tags = TAG_BY_CONTENT_TYPE[contentType] ? [TAG_BY_CONTENT_TYPE[contentType]] : ALL_TAGS

  tags.forEach(revalidateTag)

  return NextResponse.json({ revalidated: tags, now: Date.now() })
}
