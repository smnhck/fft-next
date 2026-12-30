/**
 * Reorder images in Contentful cake entries so that priority images come first.
 *
 * Reads priority flags from the old database export (cake_images_new.json),
 * matches them to Cloudinary public_ids in Contentful image arrays,
 * and moves priority=1 images to the front.
 *
 * Usage:
 *   node scripts/reorder-priority-images.mjs              # dry-run
 *   node scripts/reorder-priority-images.mjs --execute     # apply changes
 */

import { readFileSync } from 'fs'
import { resolve, dirname } from 'path'
import { fileURLToPath } from 'url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = resolve(__dirname, '..')

// ─── Config ──────────────────────────────────────────────────────────────────

const envFile = readFileSync(resolve(root, '.env'), 'utf-8')
const env = Object.fromEntries(
  envFile.split('\n').filter(l => l && !l.startsWith('#')).map(l => {
    const [k, ...v] = l.split('=')
    return [k.trim(), v.join('=').trim()]
  })
)

const SPACE_ID = env.CONTENTFUL_SPACE_ID
const CMA_TOKEN = env.CONTENTFUL_MANAGEMENT_TOKEN
const ENV_ID = 'master'
const BASE = `https://api.contentful.com/spaces/${SPACE_ID}/environments/${ENV_ID}`
const LOCALE = 'en-US'

const DRY_RUN = !process.argv.includes('--execute')

if (!SPACE_ID || !CMA_TOKEN) {
  console.error('Missing CONTENTFUL_SPACE_ID or CONTENTFUL_MANAGEMENT_TOKEN in .env')
  process.exit(1)
}

// ─── Contentful API ──────────────────────────────────────────────────────────

async function api(path, options = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      'Authorization': `Bearer ${CMA_TOKEN}`,
      'Content-Type': 'application/vnd.contentful.management.v1+json',
      ...options.headers,
    },
  })
  if (!res.ok) {
    const text = await res.text()
    console.error(`  API error ${res.status} for ${path}:`, text.slice(0, 200))
    return null
  }
  const text = await res.text()
  if (!text) return { ok: true }
  return JSON.parse(text)
}

async function fetchAllCakeEntries() {
  let skip = 0
  const limit = 100
  const entries = []
  let total = Infinity
  while (skip < total) {
    const data = await api(`/entries?content_type=cake&limit=${limit}&skip=${skip}`)
    if (!data) break
    total = data.total
    entries.push(...data.items)
    skip += limit
  }
  return entries
}

// ─── Load export data ────────────────────────────────────────────────────────

function loadJson(relativePath) {
  const raw = readFileSync(resolve(root, relativePath), 'utf-8')
  const parsed = JSON.parse(raw)
  const tableEntry = parsed.find(e => e.type === 'table')
  return tableEntry ? tableEntry.data : parsed
}

const cakeImages = loadJson('migration/cake_images_new.json')
const cakes = loadJson('migration/cakes_new.json')

// Build cake_id -> slug lookup
const cakeById = new Map(cakes.map(c => [c.id, c]))

// Build a set of priority filenames per cake slug
// Key: cake slug, Value: Set of filenames (without path/extension) that have priority=1
const priorityByCakeSlug = new Map()

for (const img of cakeImages) {
  if (img.priority !== '1') continue

  const cake = cakeById.get(img.cake_id)
  if (!cake) continue

  const filename = img.path
    .replace(/^\/storage\/uploads\//, '')
    .replace(/\.[^.]+$/, '')

  if (!priorityByCakeSlug.has(cake.identifier)) {
    priorityByCakeSlug.set(cake.identifier, new Set())
  }
  priorityByCakeSlug.get(cake.identifier).add(filename)
}

console.log(`Found ${priorityByCakeSlug.size} cakes with priority images.\n`)

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  console.log(DRY_RUN ? '=== DRY RUN (pass --execute to apply) ===\n' : '=== EXECUTING ===\n')

  const entries = await fetchAllCakeEntries()
  console.log(`Fetched ${entries.length} cake entries from Contentful.\n`)

  let reordered = 0
  let skipped = 0
  let alreadyCorrect = 0
  let errors = 0

  for (const entry of entries) {
    const slug = entry.fields.slug?.[LOCALE]
    if (!slug) continue

    const priorityFilenames = priorityByCakeSlug.get(slug)
    if (!priorityFilenames) continue

    const images = entry.fields.images?.[LOCALE]
    if (!Array.isArray(images) || images.length <= 1) {
      skipped++
      continue
    }

    // Check if any image needs to move to front
    // A priority image's public_id contains the filename: "fft/1710076330_IMG_4790"
    const isPriority = (img) => {
      const publicId = img.public_id || ''
      // Extract filename from public_id: "fft/1710076330_IMG_4790" -> "1710076330_IMG_4790"
      const filename = publicId.replace(/^fft\//, '')
      return priorityFilenames.has(filename)
    }

    // Check if first image is already a priority image
    if (isPriority(images[0])) {
      alreadyCorrect++
      continue
    }

    // Find the first priority image in the array
    const priorityIndex = images.findIndex(isPriority)
    if (priorityIndex === -1) {
      // Priority image not found in Contentful array — might have different public_id format
      console.warn(`  Warning: Priority image for "${slug}" not found in Contentful images array`)
      console.warn(`    Looking for filenames: ${[...priorityFilenames].join(', ')}`)
      console.warn(`    Contentful public_ids: ${images.map(i => i.public_id).join(', ')}`)
      skipped++
      continue
    }

    // Reorder: move priority image to front
    const newImages = [
      images[priorityIndex],
      ...images.slice(0, priorityIndex),
      ...images.slice(priorityIndex + 1),
    ]

    const title = entry.fields.title?.[LOCALE] || slug

    if (DRY_RUN) {
      console.log(`[REORDER] "${title}"`)
      console.log(`  Before: ${images.map(i => i.public_id).join(', ')}`)
      console.log(`  After:  ${newImages.map(i => i.public_id).join(', ')}`)
      console.log()
      reordered++
    } else {
      entry.fields.images[LOCALE] = newImages

      const updated = await api(`/entries/${entry.sys.id}`, {
        method: 'PUT',
        headers: { 'X-Contentful-Version': String(entry.sys.version) },
        body: JSON.stringify({ fields: entry.fields }),
      })

      if (updated) {
        // Publish the updated entry
        await api(`/entries/${entry.sys.id}/published`, {
          method: 'PUT',
          headers: { 'X-Contentful-Version': String(updated.sys.version) },
        })
        reordered++
        if (reordered % 10 === 0) console.log(`Reordered ${reordered} entries...`)
        await sleep(200)
      } else {
        errors++
        console.error(`  Failed to update "${title}"`)
      }
    }
  }

  console.log('\n=== Summary ===')
  console.log(`Reordered:        ${reordered}`)
  console.log(`Already correct:  ${alreadyCorrect}`)
  console.log(`Skipped:          ${skipped}`)
  if (!DRY_RUN) console.log(`Errors:           ${errors}`)
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

main().catch(err => {
  console.error('Fatal error:', err)
  process.exit(1)
})
