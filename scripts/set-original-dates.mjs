/**
 * 1. Add an "originalDate" (Date) field to the cake content type if missing.
 * 2. Populate it from the created_at values in migration JSON files.
 *
 * Usage: node scripts/set-original-dates.mjs [--dry-run]
 */

import { readFileSync } from 'fs'

const envFile = readFileSync('.env', 'utf-8')
const env = Object.fromEntries(
  envFile.split('\n').filter(l => l && !l.startsWith('#')).map(l => {
    const idx = l.indexOf('=')
    return idx > 0 ? [l.substring(0, idx).trim(), l.substring(idx + 1).trim()] : null
  }).filter(Boolean)
)

const SPACE_ID = env.CONTENTFUL_SPACE_ID
const CMA_TOKEN = env.CONTENTFUL_MANAGEMENT_TOKEN
const ENV_ID = 'master'
const BASE = `https://api.contentful.com/spaces/${SPACE_ID}/environments/${ENV_ID}`
const DRY_RUN = process.argv.includes('--dry-run')

async function api(path, options = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      'Authorization': `Bearer ${CMA_TOKEN}`,
      'Content-Type': 'application/vnd.contentful.management.v1+json',
      ...options.headers,
    },
  })
  const text = await res.text()
  if (!res.ok) {
    let msg
    try { msg = JSON.parse(text).message } catch { msg = text }
    console.error(`API error ${res.status} for ${path}:`, msg)
    return null
  }
  return text ? JSON.parse(text) : null
}

function normalizeSlug(slug) {
  return slug
    .toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/ê/g, 'e').replace(/é/g, 'e').replace(/è/g, 'e')
    .replace(/â/g, 'a').replace(/à/g, 'a')
    .replace(/ô/g, 'o').replace(/î/g, 'i').replace(/û/g, 'u')
    .replace(/[\u201E\u201C\u201D\u201F\u201A\u2018\u2019\u0022\u0027\u2032\u2033]/g, '')
    .replace(/&/g, 'und')
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
}

// ── Step 1: Ensure the field exists on the content type ─────────────────────

async function ensureField() {
  const ct = await api('/content_types/cake')
  if (!ct) throw new Error('Could not fetch cake content type')

  const hasField = ct.fields.some(f => f.id === 'originalDate')
  if (hasField) {
    console.log('Field "originalDate" already exists on cake content type')
    return
  }

  console.log('Adding "originalDate" field to cake content type...')
  if (DRY_RUN) { console.log('  (skipped — dry run)'); return }

  ct.fields.push({
    id: 'originalDate',
    name: 'Original Date',
    type: 'Date',
    localized: false,
    required: false,
  })

  const updated = await api('/content_types/cake', {
    method: 'PUT',
    headers: { 'X-Contentful-Version': String(ct.sys.version) },
    body: JSON.stringify({ name: ct.name, displayField: ct.displayField, fields: ct.fields }),
  })

  if (!updated) throw new Error('Failed to update content type')

  // Activate (publish) the content type
  const published = await api('/content_types/cake/published', {
    method: 'PUT',
    headers: { 'X-Contentful-Version': String(updated.sys.version) },
  })
  if (!published) throw new Error('Failed to publish content type')
  console.log('Field added and content type published')
}

// ── Step 2: Build date lookup from migration data ───────────────────────────

function buildDateLookup() {
  const lookup = new Map() // normalized slug → ISO date string

  for (const file of ['migration/cakes.json', 'migration/cakes_new.json']) {
    let raw
    try { raw = JSON.parse(readFileSync(file, 'utf-8')) } catch { continue }
    const tableEntry = raw.find(e => e.type === 'table')
    if (!tableEntry?.data) continue

    for (const cake of tableEntry.data) {
      if (!cake.identifier || !cake.created_at) continue
      // Convert "YYYY-MM-DD HH:MM:SS" → ISO 8601
      const iso = cake.created_at.replace(' ', 'T') + '.000Z'
      const normalized = normalizeSlug(cake.identifier)
      lookup.set(normalized, iso)
      if (cake.title) lookup.set(cake.title.toLowerCase(), iso)
    }
  }

  return lookup
}

// ── Step 3: Update all cake entries ─────────────────────────────────────────

async function main() {
  await ensureField()

  const dateLookup = buildDateLookup()
  console.log(`Built lookup with ${dateLookup.size} entries from migration files`)

  // Fetch all cake entries
  let skip = 0
  const limit = 100
  let total = Infinity
  const entries = []

  while (skip < total) {
    const data = await api(`/entries?content_type=cake&select=sys.id,sys.version,fields.slug,fields.title&limit=${limit}&skip=${skip}`)
    if (!data) break
    total = data.total
    entries.push(...data.items)
    skip += limit
  }

  console.log(`Found ${entries.length} cake entries in Contentful\n`)

  let updated = 0
  let skipped = 0
  let unmatched = 0
  const unmatchedList = []

  for (const entry of entries) {
    const slug = entry.fields.slug?.['en-US']
    const title = entry.fields.title?.['en-US'] ?? '(no title)'

    let isoDate = dateLookup.get(slug)
    if (!isoDate) isoDate = dateLookup.get(title.toLowerCase())

    if (!isoDate) {
      unmatchedList.push({ title, slug })
      unmatched++
      continue
    }

    console.log(`  ${title}  →  ${isoDate}`)

    if (DRY_RUN) { updated++; continue }

    const fullEntry = await api(`/entries/${entry.sys.id}`)
    if (!fullEntry) continue

    const currentDate = fullEntry.fields.originalDate?.['en-US'] ?? ''
    if (currentDate === isoDate) {
      skipped++
      continue
    }

    const putData = await api(`/entries/${entry.sys.id}`, {
      method: 'PUT',
      headers: { 'X-Contentful-Version': String(fullEntry.sys.version) },
      body: JSON.stringify({
        fields: {
          ...fullEntry.fields,
          originalDate: { 'en-US': isoDate },
        },
      }),
    })

    if (putData) {
      await api(`/entries/${entry.sys.id}/published`, {
        method: 'PUT',
        headers: { 'X-Contentful-Version': String(putData.sys.version) },
      })
      updated++
    }
  }

  if (unmatchedList.length > 0) {
    console.log(`\n--- UNMATCHED (${unmatchedList.length}) ---`)
    for (const u of unmatchedList) {
      console.log(`  "${u.title}" (slug: ${u.slug})`)
    }
  }

  console.log(`\nDone: ${updated} updated, ${skipped} already correct, ${unmatched} unmatched${DRY_RUN ? ' (dry run)' : ''}`)
}

main().catch(console.error)
