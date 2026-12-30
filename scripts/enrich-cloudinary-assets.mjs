/**
 * Enrich Cloudinary assets with metadata from the old database export.
 *
 * Sets display_name, context (alt/caption/cake_slug), tags (category + cake slug),
 * and moves assets into category subfolders (fft/{category-slug}/).
 *
 * Usage:
 *   node scripts/enrich-cloudinary-assets.mjs --dry-run        # preview changes
 *   node scripts/enrich-cloudinary-assets.mjs --execute         # apply all
 *   node scripts/enrich-cloudinary-assets.mjs --execute --limit 5  # apply to first 5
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

const CLOUD_NAME = env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME
const API_KEY = env.CLOUDINARY_API_KEY
const API_SECRET = env.CLOUDINARY_API_SECRET

const DRY_RUN = !process.argv.includes('--execute')
const LIMIT = (() => {
  const idx = process.argv.indexOf('--limit')
  return idx !== -1 ? parseInt(process.argv[idx + 1], 10) : Infinity
})()

if (!CLOUD_NAME || !API_KEY || !API_SECRET) {
  console.error('Missing Cloudinary env vars. Check .env file.')
  process.exit(1)
}

const AUTH = Buffer.from(`${API_KEY}:${API_SECRET}`).toString('base64')

// ─── Load export data ────────────────────────────────────────────────────────

function loadJson(relativePath) {
  const raw = readFileSync(resolve(root, relativePath), 'utf-8')
  const parsed = JSON.parse(raw)
  // PHPMyAdmin exports have a header, database, and table entry
  const tableEntry = parsed.find(e => e.type === 'table')
  return tableEntry ? tableEntry.data : parsed
}

const cakeImages = loadJson('migration/cake_images_new.json')
const cakes = loadJson('migration/cakes_new.json')
const categories = loadJson('migration/categories.json')

// Build lookup maps
const cakeById = new Map(cakes.map(c => [c.id, c]))
const categoryBySlug = new Map(categories.map(c => [c.identifier, c]))

// Build filename -> metadata map
// Export path: /storage/uploads/1709561872_IMG_1132.jpeg
// Cloudinary public_id: fft/1709561872_IMG_1132
const metadataByFilename = new Map()

for (const img of cakeImages) {
  const filename = img.path
    .replace(/^\/storage\/uploads\//, '')
    .replace(/\.[^.]+$/, '') // strip extension

  const cake = cakeById.get(img.cake_id)
  if (!cake) {
    console.warn(`Warning: cake_id ${img.cake_id} not found for image ${filename}`)
    continue
  }

  const category = categoryBySlug.get(cake.category)

  metadataByFilename.set(filename, {
    altText: img.alt_text,
    cakeName: cake.title,
    cakeSlug: cake.identifier,
    categorySlug: cake.category,
    categoryDisplayName: category?.display_name || cake.category,
  })
}

console.log(`Loaded ${metadataByFilename.size} image-to-cake mappings from export data.\n`)

// ─── Cloudinary API helpers ──────────────────────────────────────────────────

async function cloudinarySearch(expression, nextCursor) {
  const body = {
    expression,
    max_results: 500,
    with_field: ['tags'],
    ...(nextCursor && { next_cursor: nextCursor }),
  }

  const res = await fetch(
    `https://api.cloudinary.com/v1_1/${CLOUD_NAME}/resources/search`,
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${AUTH}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    }
  )

  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Search failed: ${res.status} ${text}`)
  }

  return res.json()
}

async function updateAsset(publicId, updates) {
  const res = await fetch(
    `https://api.cloudinary.com/v1_1/${CLOUD_NAME}/resources/image/upload/${publicId}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${AUTH}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(updates),
    }
  )

  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Update failed for ${publicId}: ${res.status} ${text}`)
  }

  return res.json()
}

// ─── Fetch all Cloudinary assets ─────────────────────────────────────────────

async function fetchAllAssets() {
  const assets = []
  let cursor = undefined

  do {
    let result
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        result = await cloudinarySearch('folder:fft', cursor)
        break
      } catch (err) {
        if (err.message.includes('Rate Limit') && attempt < 3) {
          const waitMinutes = attempt * 2
          console.log(`Search rate limited. Waiting ${waitMinutes} minutes...`)
          await sleep(waitMinutes * 60 * 1000)
        } else {
          throw err
        }
      }
    }
    assets.push(...result.resources)
    cursor = result.next_cursor
    console.log(`Fetched ${assets.length} / ${result.total_count} assets...`)
  } while (cursor)

  return assets
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  console.log(DRY_RUN ? '=== DRY RUN (pass --execute to apply) ===\n' : '=== EXECUTING ===\n')

  const assets = await fetchAllAssets()
  console.log(`\nTotal Cloudinary assets: ${assets.length}\n`)

  let matched = 0
  let unmatched = 0
  let skipped = 0
  let updated = 0
  let errors = 0
  const unmatchedAssets = []

  for (const asset of assets) {
    if (matched >= LIMIT) break

    // Extract filename from public_id: "fft/1709561872_IMG_1132" -> "1709561872_IMG_1132"
    const filename = asset.public_id.replace(/^fft\//, '')
    const meta = metadataByFilename.get(filename)

    if (!meta) {
      unmatched++
      unmatchedAssets.push(asset.public_id)
      continue
    }

    // Skip already-enriched assets (have tags from a previous run)
    if (asset.tags && asset.tags.length > 0) {
      skipped++
      continue
    }

    matched++

    const contextStr = `alt=${escapeContext(meta.altText)}|caption=${escapeContext(meta.cakeName)}|cake_slug=${escapeContext(meta.cakeSlug)}`
    const tags = [meta.categorySlug, meta.cakeSlug]
    const targetFolder = `fft/${meta.categorySlug}`

    if (DRY_RUN) {
      console.log(`[DRY RUN] ${asset.public_id}`)
      console.log(`  display_name: ${meta.altText}`)
      console.log(`  context:      ${contextStr}`)
      console.log(`  tags:         ${tags.join(', ')}`)
      console.log(`  folder:       ${targetFolder}`)
      console.log()
    } else {
      try {
        await updateAssetWithRetry(asset.public_id, {
          display_name: meta.altText,
          context: contextStr,
          tags: tags.join(','),
          asset_folder: targetFolder,
        })
        updated++
        if (updated % 10 === 0) console.log(`Updated ${updated} assets...`)
        // Pace requests to avoid hitting rate limits too fast
        await sleep(500)
      } catch (err) {
        errors++
        console.error(`Error updating ${asset.public_id}: ${err.message}`)
      }
    }
  }

  // Summary
  console.log('\n=== Summary ===')
  console.log(`Matched:   ${matched}`)
  console.log(`Skipped:   ${skipped} (already enriched)`)
  console.log(`Unmatched: ${unmatched}`)
  if (!DRY_RUN) {
    console.log(`Updated:   ${updated}`)
    console.log(`Errors:    ${errors}`)
  }

  if (unmatchedAssets.length > 0) {
    console.log(`\nUnmatched assets (no export data found):`)
    for (const id of unmatchedAssets) {
      console.log(`  ${id}`)
    }
  }
}

async function updateAssetWithRetry(publicId, updates, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await updateAsset(publicId, updates)
    } catch (err) {
      if (err.message.includes('Rate Limit') && attempt < retries) {
        const waitMinutes = attempt * 2
        console.log(`Rate limited. Waiting ${waitMinutes} minutes before retry (attempt ${attempt}/${retries})...`)
        await sleep(waitMinutes * 60 * 1000)
      } else {
        throw err
      }
    }
  }
}

// ─── Utilities ───────────────────────────────────────────────────────────────

function escapeContext(value) {
  // Cloudinary context values: escape =, |, and "
  return value.replace(/\\/g, '\\\\').replace(/=/g, '\\=').replace(/\|/g, '\\|').replace(/"/g, '\\"')
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

main().catch(err => {
  console.error('Fatal error:', err)
  process.exit(1)
})
