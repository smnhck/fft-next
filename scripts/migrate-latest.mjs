/**
 * Bring Contentful + Cloudinary in line with the latest live website export
 * (migration/cakes_today.json + migration/cake_images_today.json).
 *
 * The previous export (cakes_new.json) is used as a baseline to map cakes whose
 * identifier changed on the live site (matched via the database id).
 *
 * Actions:
 *   1. Upload new images to Cloudinary (from the live site)
 *   2. Update existing cakes: title, slug, teaser, category, images (add/remove/reorder)
 *   3. Create new cakes
 *   4. Delete cakes that no longer exist on the live site
 *   5. Delete categories that no longer exist on the live site
 *   6. Update Cloudinary metadata (tags/context) of cakes that were moved or renamed
 *   7. Optionally delete Cloudinary assets that are no longer referenced anywhere
 *
 * Usage:
 *   node scripts/migrate-latest.mjs                          # dry-run (reads via CMA)
 *   node scripts/migrate-latest.mjs --source=preview         # dry-run, read via Preview API
 *   node scripts/migrate-latest.mjs --execute                # apply
 *   node scripts/migrate-latest.mjs --execute --delete-removed-images
 */

import { readFileSync } from 'fs'
import { createHash } from 'crypto'

// ─── Config ──────────────────────────────────────────────────────────────────

const envFile = readFileSync('.env', 'utf-8')
const env = Object.fromEntries(
  envFile.split(/\r?\n/).filter(l => l && !l.startsWith('#') && l.includes('=')).map(l => {
    const idx = l.indexOf('=')
    return [l.substring(0, idx).trim(), l.substring(idx + 1).trim()]
  })
)

const SPACE_ID = env.CONTENTFUL_SPACE_ID
const CMA_TOKEN = env.CONTENTFUL_MANAGEMENT_TOKEN
const ENV_ID = 'master'
const BASE = `https://api.contentful.com/spaces/${SPACE_ID}/environments/${ENV_ID}`
const PREVIEW_BASE = `https://preview.contentful.com/spaces/${SPACE_ID}/environments/${ENV_ID}`
const LOCALE = 'en-US'
const LIVE_BASE_URL = 'https://franzis-fabelhafte-toertchen.de'

const CLOUDINARY_CLOUD = env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME
const CLOUDINARY_KEY = env.CLOUDINARY_API_KEY
const CLOUDINARY_SECRET = env.CLOUDINARY_API_SECRET
const CLOUDINARY_AUTH = Buffer.from(`${CLOUDINARY_KEY}:${CLOUDINARY_SECRET}`).toString('base64')

const EXECUTE = process.argv.includes('--execute')
const DELETE_REMOVED_IMAGES = process.argv.includes('--delete-removed-images')
const SOURCE = process.argv.find(a => a.startsWith('--source='))?.split('=')[1] ?? 'cma'

if (EXECUTE && SOURCE !== 'cma') {
  console.error('--execute requires reading via the Management API (omit --source).')
  process.exit(1)
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function api(path, options = {}) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const res = await fetch(`${BASE}${path}`, {
      ...options,
      headers: {
        'Authorization': `Bearer ${CMA_TOKEN}`,
        'Content-Type': 'application/vnd.contentful.management.v1+json',
        ...options.headers,
      },
    })
    if (res.status === 429) {
      await sleep(1000 * attempt)
      continue
    }
    const text = await res.text()
    if (!res.ok) {
      let msg
      try { msg = JSON.parse(text).message } catch { msg = text.slice(0, 200) }
      throw new Error(`Contentful ${res.status} for ${options.method ?? 'GET'} ${path}: ${msg}`)
    }
    return text ? JSON.parse(text) : null
  }
  throw new Error(`Contentful rate limit exceeded for ${path}`)
}

async function previewApi(path) {
  const res = await fetch(`${PREVIEW_BASE}${path}`, {
    headers: { 'Authorization': `Bearer ${env.CONTENTFUL_PREVIEW_ACCESS_TOKEN}` },
  })
  if (!res.ok) throw new Error(`Preview API ${res.status} for ${path}: ${await res.text()}`)
  return res.json()
}

async function fetchAll(contentType) {
  const entries = []
  let skip = 0
  let total = Infinity
  while (skip < total) {
    const data = SOURCE === 'preview'
      ? await previewApi(`/entries?content_type=${contentType}&locale=*&limit=100&skip=${skip}`)
      : await api(`/entries?content_type=${contentType}&limit=100&skip=${skip}`)
    total = data.total
    entries.push(...data.items)
    skip += 100
  }
  return entries
}

async function saveAndPublish(entry, fields) {
  const updated = await api(`/entries/${entry.sys.id}`, {
    method: 'PUT',
    headers: { 'X-Contentful-Version': String(entry.sys.version) },
    body: JSON.stringify({ fields }),
  })
  await api(`/entries/${entry.sys.id}/published`, {
    method: 'PUT',
    headers: { 'X-Contentful-Version': String(updated.sys.version) },
  })
  await sleep(150)
}

async function unpublishAndDelete(entry) {
  if (entry.sys.publishedVersion) {
    await api(`/entries/${entry.sys.id}/published`, { method: 'DELETE' })
  }
  await api(`/entries/${entry.sys.id}`, { method: 'DELETE' })
  await sleep(150)
}

function normalizeSlug(slug) {
  return slug
    .toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/ê/g, 'e').replace(/é/g, 'e').replace(/è/g, 'e')
    .replace(/â/g, 'a').replace(/à/g, 'a').replace(/ô/g, 'o').replace(/î/g, 'i').replace(/û/g, 'u')
    .replace(/[\u201E\u201C\u201D\u201F\u201A\u2018\u2019\u0022\u0027\u2032\u2033]/g, '')
    .replace(/&/g, 'und')
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
}

// "/storage/uploads/1709561872_IMG_1132.jpeg" -> "1709561872_IMG_1132"
// "fft/1709561872_IMG_1132" or "fft/torten-und-toertchen/1709561872_IMG_1132" -> "1709561872_IMG_1132"
function basename(pathOrPublicId) {
  return pathOrPublicId.split('/').pop().replace(/\.[^.]+$/, '')
}

function escapeContext(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/=/g, '\\=').replace(/\|/g, '\\|').replace(/"/g, '\\"')
}

function cloudinarySign(params) {
  const str = Object.keys(params).sort().map(k => `${k}=${params[k]}`).join('&')
  return createHash('sha1').update(str + CLOUDINARY_SECRET).digest('hex')
}

// The account uses fixed folder mode: the folder is part of the public_id and
// display_name is not supported.
async function uploadToCloudinary(imageUrl, { publicId, context, tags }) {
  const params = {
    public_id: publicId,
    context,
    tags: tags.join(','),
    overwrite: 'false',
    timestamp: String(Math.floor(Date.now() / 1000)),
  }
  const form = new URLSearchParams({ ...params, file: imageUrl, api_key: CLOUDINARY_KEY, signature: cloudinarySign(params) })
  const res = await fetch(`https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD}/image/upload`, { method: 'POST', body: form })
  if (!res.ok) throw new Error(`Cloudinary upload ${res.status} for ${publicId}: ${(await res.text()).slice(0, 200)}`)
  return res.json()
}

async function cloudinaryAdmin(path, options = {}) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(`https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD}${path}`, {
      ...options,
      headers: { Authorization: `Basic ${CLOUDINARY_AUTH}`, 'Content-Type': 'application/json', ...options.headers },
    })
    const text = await res.text()
    if (res.status === 420 || res.status === 429) {
      console.log(`  Cloudinary rate limited, waiting ${attempt * 2} minutes...`)
      await sleep(attempt * 2 * 60 * 1000)
      continue
    }
    if (!res.ok) throw new Error(`Cloudinary ${res.status} for ${path}: ${text.slice(0, 200)}`)
    return JSON.parse(text)
  }
  throw new Error(`Cloudinary rate limit exceeded for ${path}`)
}

function toContentfulImage(result, alt) {
  return {
    url: result.url,
    type: result.type,
    bytes: result.bytes,
    width: result.width,
    format: result.format,
    height: result.height,
    context: { custom: { alt } },
    version: result.version,
    public_id: result.public_id,
    created_at: result.created_at,
    secure_url: result.secure_url,
    resource_type: result.resource_type,
  }
}

const link = id => ({ sys: { type: 'Link', linkType: 'Entry', id } })
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

// ─── Load export data ────────────────────────────────────────────────────────

function loadJson(path) {
  const raw = JSON.parse(readFileSync(path, 'utf-8'))
  // PHPMyAdmin export format: array with header, database, then table with data
  const tableEntry = raw.find(r => r.type === 'table')
  return tableEntry?.data ?? raw
}

const baselineCakes = loadJson('migration/cakes_new.json')
const liveCakes = loadJson('migration/cakes_today.json')
const liveImages = loadJson('migration/cake_images_today.json')

const baselineById = new Map(baselineCakes.map(c => [c.id, c]))
const liveCategorySlugs = new Set(liveCakes.map(c => c.category))

// Listed in the export, but the file is missing on the live server (404)
const MISSING_ON_LIVE = new Set(['1782587635_IMG_7898', '1777801921_IMG_5015'])

// cake_id -> images ordered by id, deduplicated by file name
const imagesByCakeId = new Map()
for (const img of [...liveImages].sort((a, b) => Number(a.id) - Number(b.id))) {
  const list = imagesByCakeId.get(img.cake_id) ?? []
  const name = basename(img.path)
  if (MISSING_ON_LIVE.has(name)) {
    console.warn(`Skipping image missing on the live site: ${img.path}`)
    continue
  }
  if (!list.some(i => i.name === name)) {
    list.push({ id: Number(img.id), name, path: img.path, alt: img.alt_text, priority: img.priority === '1' })
  }
  imagesByCakeId.set(img.cake_id, list)
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  console.log(EXECUTE ? '=== EXECUTING ===' : `=== DRY RUN (source: ${SOURCE}; pass --execute to apply) ===`)
  if (DELETE_REMOVED_IMAGES) console.log('Unreferenced Cloudinary assets will be deleted.')

  const [cfCakes, cfCategories, cfStages, cfImageBreaks] = await Promise.all([
    fetchAll('cake'), fetchAll('category'), fetchAll('stage'), fetchAll('imageBreak'),
  ])
  console.log(`Contentful: ${cfCakes.length} cakes, ${cfCategories.length} categories`)
  console.log(`Live export: ${liveCakes.length} cakes, ${liveImages.length} images\n`)

  const categoryIdBySlug = new Map(cfCategories.map(c => [c.fields.slug?.[LOCALE], c.sys.id]))
  for (const slug of liveCategorySlugs) {
    if (!categoryIdBySlug.has(slug)) throw new Error(`Category "${slug}" missing in Contentful`)
  }

  const cfBySlug = new Map(cfCakes.map(e => [e.fields.slug?.[LOCALE], e]))

  // All Cloudinary images currently in Contentful, by file name
  const cfImageByName = new Map()
  for (const entry of cfCakes) {
    for (const img of entry.fields.images?.[LOCALE] ?? []) cfImageByName.set(basename(img.public_id), img)
  }

  // ── Plan ───────────────────────────────────────────────────────────────────
  const updates = []   // { entry, live, fields, changes }
  const creates = []   // { live, slug }
  const matchedIds = new Set()
  const cloudinaryRetags = []  // { publicId, live, alt }

  for (const live of liveCakes) {
    const slug = normalizeSlug(live.identifier)
    const baseline = baselineById.get(live.id)
    const entry = cfBySlug.get(slug) ?? (baseline && cfBySlug.get(normalizeSlug(baseline.identifier)))
    if (!entry) {
      creates.push({ live, slug })
      continue
    }
    matchedIds.add(entry.sys.id)
    if (entry.fields.slug[LOCALE] !== slug && cfBySlug.has(slug)) {
      throw new Error(`Cannot rename ${entry.fields.slug[LOCALE]} -> ${slug}: slug already taken`)
    }

    const fields = structuredClone(entry.fields)
    const changes = []
    const set = (key, value, label = key) => {
      if (same(fields[key]?.[LOCALE], value)) return
      changes.push(label)
      fields[key] = { [LOCALE]: value }
    }

    set('title', live.title)
    set('slug', slug)
    set('teaser', live.description ?? '')
    set('categories', [link(categoryIdBySlug.get(live.category))], `category -> ${live.category}`)

    // Images: keep current order for remaining images, append new ones, then
    // make sure a priority image comes first.
    const wanted = imagesByCakeId.get(live.id) ?? []
    const wantedByName = new Map(wanted.map(i => [i.name, i]))
    const current = entry.fields.images?.[LOCALE] ?? []
    const kept = current.filter(img => wantedByName.has(basename(img.public_id)))
    const keptNames = new Set(kept.map(img => basename(img.public_id)))
    const images = [...kept, ...wanted.filter(i => !keptNames.has(i.name)).map(i => ({ pending: i }))]
    const nameOf = img => img.pending?.name ?? basename(img.public_id)
    const priorityNames = new Set(wanted.filter(i => i.priority).map(i => i.name))
    if (priorityNames.size && !priorityNames.has(nameOf(images[0]))) {
      // Several priority images: prefer the most recently uploaded one
      const idx = images.findLastIndex(img => priorityNames.has(nameOf(img)))
      images.unshift(...images.splice(idx, 1))
    }

    const removed = current.length - kept.length
    const added = images.length - kept.length
    const reordered = !same(images.filter(i => !i.pending).map(nameOf), kept.map(nameOf))
    if (removed || added || reordered) {
      changes.push(`images (${[added && `+${added}`, removed && `-${removed}`, reordered && 'reordered'].filter(Boolean).join(', ')})`)
      fields.images = { [LOCALE]: images }
    }

    if (changes.length) updates.push({ entry, live, fields, changes })

    // Cloudinary metadata follows the cake's category/slug/title
    if (baseline && (baseline.category !== live.category || baseline.identifier !== live.identifier || baseline.title !== live.title)) {
      for (const img of kept) cloudinaryRetags.push({ publicId: img.public_id, live, alt: wantedByName.get(basename(img.public_id)).alt })
    }
  }

  const deletes = cfCakes.filter(e => !matchedIds.has(e.sys.id))
  const categoryDeletes = cfCategories.filter(c => !liveCategorySlugs.has(c.fields.slug?.[LOCALE]))

  // Images to upload (not yet in Contentful)
  const uploads = new Map() // name -> { image, live }
  for (const live of liveCakes) {
    for (const image of imagesByCakeId.get(live.id) ?? []) {
      if (!cfImageByName.has(image.name) && !uploads.has(image.name)) uploads.set(image.name, { image, live })
    }
  }

  // Cloudinary assets no longer referenced after the migration
  const stillReferenced = new Set([
    ...liveImages.map(i => basename(i.path)),
    ...[...cfCategories.filter(c => !categoryDeletes.includes(c)), ...cfStages, ...cfImageBreaks]
      .flatMap(e => Object.values(e.fields))
      .flatMap(f => Array.isArray(f?.[LOCALE]) ? f[LOCALE] : [])
      .filter(v => v?.public_id)
      .map(v => basename(v.public_id)),
  ])
  const orphanedAssets = [...cfImageByName.values()].filter(img => !stillReferenced.has(basename(img.public_id)))
  for (const cat of categoryDeletes) {
    for (const img of cat.fields.image?.[LOCALE] ?? []) {
      if (!stillReferenced.has(basename(img.public_id)) && !orphanedAssets.some(o => o.public_id === img.public_id)) orphanedAssets.push(img)
    }
  }

  // ── Report ─────────────────────────────────────────────────────────────────
  console.log(`── Images to upload: ${uploads.size}`)
  console.log(`\n── Cakes to update: ${updates.length}`)
  for (const u of updates) console.log(`  ${u.entry.fields.slug[LOCALE]}: ${u.changes.join('; ')}`)
  console.log(`\n── Cakes to create: ${creates.length}`)
  for (const c of creates) console.log(`  ${c.slug} [${c.live.category}] (${imagesByCakeId.get(c.live.id)?.length ?? 0} images)`)
  console.log(`\n── Cakes to delete: ${deletes.length}`)
  for (const e of deletes) console.log(`  ${e.fields.slug?.[LOCALE]} (${e.fields.title?.[LOCALE]})`)
  console.log(`\n── Categories to delete: ${categoryDeletes.length}`)
  for (const c of categoryDeletes) console.log(`  ${c.fields.slug?.[LOCALE]} (${c.fields.title?.[LOCALE]})`)
  console.log(`\n── Cloudinary assets to re-tag (moved/renamed cakes): ${cloudinaryRetags.length}`)
  console.log(`── Cloudinary assets no longer referenced: ${orphanedAssets.length}${DELETE_REMOVED_IMAGES ? ' (will be deleted)' : ' (kept; pass --delete-removed-images to delete)'}`)

  if (!EXECUTE) return

  // ── 1. Upload new images ───────────────────────────────────────────────────
  console.log('\n── Uploading images ──')
  const uploaded = new Map()
  // Workers share one iterator, so each image is uploaded once
  const queue = uploads.entries()
  await Promise.all(Array.from({ length: 5 }, async () => {
    for (const [name, { image, live }] of queue) {
      const result = await uploadToCloudinary(`${LIVE_BASE_URL}${image.path}`, {
        publicId: `fft/${live.category}/${name}`,
        context: `alt=${escapeContext(image.alt || live.title)}|caption=${escapeContext(live.title)}|cake_slug=${escapeContext(live.identifier)}`,
        tags: [live.category, live.identifier],
      })
      uploaded.set(name, result)
      if (uploaded.size % 10 === 0) console.log(`  ${uploaded.size}/${uploads.size}`)
    }
  }))
  console.log(`  Uploaded ${uploaded.size} images`)

  const resolveImages = images => images.map(img => img.pending
    ? toContentfulImage(uploaded.get(img.pending.name) ?? cfImageByName.get(img.pending.name), img.pending.alt)
    : img)

  // ── 2. Update existing cakes ───────────────────────────────────────────────
  console.log('\n── Updating cakes ──')
  for (const u of updates) {
    if (u.fields.images) u.fields.images[LOCALE] = resolveImages(u.fields.images[LOCALE])
    await saveAndPublish(u.entry, u.fields)
    console.log(`  ✓ ${u.fields.slug[LOCALE]}`)
  }

  // ── 3. Create new cakes ────────────────────────────────────────────────────
  console.log('\n── Creating cakes ──')
  for (const { live, slug } of creates) {
    const images = resolveImages((imagesByCakeId.get(live.id) ?? []).map(i => ({ pending: i })))
    const priorityNames = new Set((imagesByCakeId.get(live.id) ?? []).filter(i => i.priority).map(i => i.name))
    const idx = images.findLastIndex(img => priorityNames.has(basename(img.public_id)))
    if (idx > 0) images.unshift(...images.splice(idx, 1))

    const created = await api('/entries', {
      method: 'POST',
      headers: { 'X-Contentful-Content-Type': 'cake' },
      body: JSON.stringify({
        fields: {
          title: { [LOCALE]: live.title },
          slug: { [LOCALE]: slug },
          teaser: { [LOCALE]: live.description ?? '' },
          categories: { [LOCALE]: [link(categoryIdBySlug.get(live.category))] },
          images: { [LOCALE]: images },
          originalDate: { [LOCALE]: live.created_at.replace(' ', 'T') + '.000Z' },
        },
      }),
    })
    await api(`/entries/${created.sys.id}/published`, {
      method: 'PUT',
      headers: { 'X-Contentful-Version': String(created.sys.version) },
    })
    console.log(`  ✓ ${slug}`)
  }

  // ── 4. Delete removed cakes ────────────────────────────────────────────────
  console.log('\n── Deleting cakes ──')
  for (const entry of deletes) {
    await unpublishAndDelete(entry)
    console.log(`  ✓ ${entry.fields.slug?.[LOCALE]}`)
  }

  // ── 5. Delete removed categories ───────────────────────────────────────────
  console.log('\n── Deleting categories ──')
  for (const cat of categoryDeletes) {
    const refs = await api(`/entries?links_to_entry=${cat.sys.id}&limit=1`)
    if (refs.total > 0) {
      console.error(`  ✗ ${cat.fields.slug?.[LOCALE]} still referenced by ${refs.total} entries, skipping`)
      continue
    }
    await unpublishAndDelete(cat)
    console.log(`  ✓ ${cat.fields.slug?.[LOCALE]}`)
  }

  // ── 6. Re-tag Cloudinary assets of moved/renamed cakes ─────────────────────
  console.log('\n── Updating Cloudinary metadata ──')
  for (const { publicId, live, alt } of cloudinaryRetags) {
    await cloudinaryAdmin(`/resources/image/upload/${publicId}`, {
      method: 'POST',
      body: JSON.stringify({
        tags: [live.category, live.identifier].join(','),
        context: `alt=${escapeContext(alt || live.title)}|caption=${escapeContext(live.title)}|cake_slug=${escapeContext(live.identifier)}`,
      }),
    })
    await sleep(300)
  }
  console.log(`  Updated ${cloudinaryRetags.length} assets`)

  // ── 7. Delete unreferenced Cloudinary assets ───────────────────────────────
  if (DELETE_REMOVED_IMAGES && orphanedAssets.length) {
    console.log('\n── Deleting unreferenced Cloudinary assets ──')
    const ids = orphanedAssets.map(img => img.public_id)
    for (let i = 0; i < ids.length; i += 100) {
      const params = ids.slice(i, i + 100).map(id => `public_ids[]=${encodeURIComponent(id)}`).join('&')
      const res = await cloudinaryAdmin(`/resources/image/upload?${params}`, { method: 'DELETE' })
      const failed = Object.entries(res.deleted).filter(([, status]) => status !== 'deleted')
      if (failed.length) console.error('  Not deleted:', failed)
    }
    console.log(`  Deleted ${ids.length} assets`)
  }

  console.log('\nDone.')
}

main().catch(err => {
  console.error('Fatal error:', err.message)
  process.exit(1)
})
