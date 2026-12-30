// Must stay in line with normalizeSlug() in scripts/migrate-latest.mjs, which
// creates the slugs stored in Contentful.
export function normalizeSlug(slug: string): string {
  return slug
    .toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/[êéè]/g, 'e').replace(/[âà]/g, 'a').replace(/ô/g, 'o').replace(/î/g, 'i').replace(/û/g, 'u')
    .replace(/[\u201E\u201C\u201D\u201F\u201A\u2018\u2019\u0022\u0027\u2032\u2033]/g, '')
    .replace(/&/g, 'und')
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
}
