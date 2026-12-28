# Old Letters V3 — rollout and boundaries

This is an additive release. Existing letters, users, payment IDs, delivery dates, token URLs, landing hero and footer do not require a migration.

## Delivered
- Pen Pal: explicit sender opt-in, verified-account recipient grouping, server-checked reply target and normal delivery schedule. A reply does not fabricate a sent archive entry.
- Open When: predefined prompts and each letter's own normal delivery schedule. The reader chooses when to read; this is not a lock based on feelings.
- Per-device working drafts with separate slots, no newly persisted passphrase, signed-in account scoping, calendar, text print / browser Save as PDF, session inspection/revocation.
- Preset wax seals, postage stamps, typed signature styling, existing postcard stationery, lazy WebGL opening with reduced-motion/CSS fallback.
- PWA offline shell caches only a static offline page. No private content, APIs, session tokens, or tokenized URLs are cached by the service worker.
- Existing canonical/SEO/Search Console verification assets remain; public llms.txt and crawler exclusions.

## Production gates and follow-on engineering
Do not enable encryption writes, run migrations, or purge existing media until a tested, restorable database **and key** backup exists. Follow SECURITY-OPERATIONS.md. No database-changing operation is part of this release.

Passkeys and mandatory MFA require a separate threat model, secure enrollment/recovery, authenticator challenge replay protection, session assurance enforcement across all sensitive routes, and integration testing. Do not call passwordless email OTP "2FA." One-time reading requires an atomic claim protocol across metadata, verification, and media requests, explicit recovery behavior and clear notice; screenshots/copies cannot be guaranteed prevented. Do not market server-side encryption as end-to-end encryption. E2EE requires client-side key management, recipient key exchange, authenticated scheduled envelopes, multi-device/recovery design, and a separate compatibility path for existing letters.

Privacy-friendly analytics should be separately reviewed with consent and no private routes, recipient identifiers, content or URL tokens tracked. Existing Google Search Console verification remains unchanged; actual Search Console ownership and indexing must be verified by an authorized owner. Full multilingual UI localization, cross-device draft sync, PDF artwork/photo inclusion and email reminders beyond the existing scheduler require additional implementation and tests.

## Browser smoke test
`scripts/test-correspondence-ui.mjs` uses a local Vite preview plus mocked API responses, and requires Playwright and its Chromium browser to be installed separately. No real accounts or delivery emails are used. Run `npm run preview` on port 4173, then `node scripts/test-correspondence-ui.mjs`.
