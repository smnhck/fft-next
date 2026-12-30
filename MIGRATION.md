# Migration tasks

Open tasks for moving franzis-fabelhafte-toertchen.de to this Next.js project.
Last updated: 2026-12-28

## 1. Content sync

- [x] Provide a new export (`migration/cakes_today.json`, `migration/cake_images_today.json`).
      201 cakes, matches the live site. Keep `migration/cakes_new.json`: the script uses it to recognise renamed cakes.
- [x] Renew the Contentful management token (checked, works)
- [x] Point `scripts/migrate-latest.mjs` to the new export and do a dry run
- [x] Back up Contentful (`migration/contentful-backup-2026-12-28T20-32-07-842Z.json`, local only)
- [x] Review the dry run: `migration/dry-run-today.log` (local only, not in git)
  - 13 cakes to create, 110 to update, **61 to delete**
  - 319 images to upload
  - Category "Plätzchen, Kekse und Kleingebäck" to delete
  - 368 Cloudinary images no longer used (kept by default)
- [x] Run `node scripts/migrate-latest.mjs --execute` (2026-12-28)
- [x] Verify the result: 201 cakes, 5 categories, all 941 images load, nothing left to migrate
- [ ] Two images return 404 on the live site and are skipped. Get the originals from Franzi, or ignore them:
  - `1782587635_IMG_7898.jpeg` ("Dreistöckige Hochzeitstorte half-naked")
  - `1777801921_IMG_5015.jpeg` (cake `kreuz-torte`)
- [ ] Testimonials: only 2 in Contentful
- [ ] Fill in or drop the unused cake fields: description, servings, allergens
- [ ] Add category descriptions (all empty)

## 2. Bugs to fix before launch

- [ ] `app/robots.txt` (`Disallow: /`) overrides `app/robots.ts` and blocks search engines. **Delete at launch, not before.**
- [x] Category pages stopped at 100 cakes; now paginated in `lib/api.ts`
- [x] Old `/toertchen/...` URLs redirect to the right cake and category (`app/toertchen/[slug]/route.ts`); removed cakes go to `/stoebern`
- [x] All 201 old cake URLs tested after the import
- [x] Cake URLs with a wrong category redirect to the right one; cake and category pages have canonical URLs
- [x] Removed `app/loading.tsx`: it made redirects and "not found" pages under `/stoebern` answer with HTTP 200 instead of 308/404
- [x] Tailwind typography plugin installed, so `prose` classes work
- [ ] Look over the text pages (AGB, Datenschutz, Über mich) in the browser, as their formatting has changed
- [x] Kontakt page description no longer mentions a "Kontaktformular"
- [x] Category filter is also shown on mobile

## 3. Go-live

- [x] Commit the open work (branch `website-migration`)
- [x] Push the branch and merge it into `main` (PR #1, 2026-12-30)
- [ ] Contentful webhook to `/api/revalidate`, with `CONTENTFUL_REVALIDATE_SECRET` in Vercel and `.env`
- [x] Vercel deployment tested (https://fft-next.vercel.app, 2026-12-30): all cake pages, old URLs, sorting and 404s OK
- [ ] Check that a push to GitHub starts a Vercel build automatically
- [ ] Add the domain in Vercel
- [ ] Franzi reviews the preview, including Impressum, Datenschutz and AGB
- [ ] Final content sync, if the live site has changed again
- [ ] Switch DNS. Only after the final sync, because images are downloaded from the old site. Keep the mail records.
- [ ] Test the redirects and submit the sitemap in Google Search Console

## 4. Can wait

- [ ] Clean up the 368 unused Cloudinary images. `--delete-removed-images` no longer finds them after the import; compare the Contentful backup with the current content instead.
- [ ] Upgrade Node 18 and Next 14
- [ ] Clean up old scripts and logs, replace the default README

## Open questions

- [x] Sort cakes newest first? Yes, confirmed 2026-12-28. Also applies to "Ähnliche Kreationen".
- [x] Really delete the 61 cakes that are no longer on the live site? Yes, confirmed 2026-12-28.
