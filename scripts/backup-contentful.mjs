/**
 * Save all Contentful entries, content types and assets to migration/ (read-only).
 *
 * Usage: node scripts/backup-contentful.mjs
 */
import { readFileSync, writeFileSync } from 'fs'

const env = Object.fromEntries(
  readFileSync('.env', 'utf-8').split(/\r?\n/).filter(l => l && !l.startsWith('#') && l.includes('=')).map(l => {
    const idx = l.indexOf('=')
    return [l.substring(0, idx).trim(), l.substring(idx + 1).trim()]
  })
)
const BASE = `https://api.contentful.com/spaces/${env.CONTENTFUL_SPACE_ID}/environments/master`

async function fetchAll(path) {
  const items = []
  let total = Infinity
  while (items.length < total) {
    const res = await fetch(`${BASE}/${path}?limit=100&skip=${items.length}&order=sys.id`, {
      headers: { Authorization: `Bearer ${env.CONTENTFUL_MANAGEMENT_TOKEN}` },
    })
    if (!res.ok) throw new Error(`Contentful ${res.status} for ${path}: ${await res.text()}`)
    const data = await res.json()
    total = data.total
    if (!data.items.length && items.length < total) throw new Error(`Incomplete result for ${path}`)
    items.push(...data.items)
  }
  return items
}

const backup = { createdAt: new Date().toISOString() }
for (const path of ['content_types', 'entries', 'assets']) backup[path] = await fetchAll(path)

const file = `migration/contentful-backup-${backup.createdAt.replace(/[:.]/g, '-')}.json`
writeFileSync(file, JSON.stringify(backup, null, 2), { flag: 'wx' })

const saved = JSON.parse(readFileSync(file, 'utf-8'))
const counts = {}
for (const e of saved.entries) counts[e.sys.contentType.sys.id] = (counts[e.sys.contentType.sys.id] ?? 0) + 1
console.log(file, counts, `content types: ${saved.content_types.length}, assets: ${saved.assets.length}`)
