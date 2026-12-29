# Old Letters: private correspondence and safe rollout

Existing accounts and sent letters retain their existing behavior. All new security modes are opt-in. Server-side encryption migration and production backups are separate, owner-approved operations; do not turn on encryption writes or execute migrations without a verified backup, key escrow and restoration test.

## Encrypted database backup

A private GitHub Actions backup repository is prepared and its synthetic-data restore test has passed. Use that no-install workflow for production only after configuring a database-scoped read-only Atlas identity and an independently escrowed backup key. Production backup and migration are not yet verified or activated. The local tools below are an optional alternative, not required on the owner’s laptop.

Install compatible MongoDB Database Tools (mongodump/mongorestore) and a local disposable MongoDB server. Use a read-only backup identity scoped to the intended database. Write the MongoDB Database Tools YAML config in a private directory (file mode 600) with your Atlas URI; never commit it, pass credentials on the command line, or paste them into chat. Store the backup key separately from the ciphertext and separately escrow the existing letter encryption keyring and other production configuration.

From the repo root:

```sh
node scripts/encrypted-backup.mjs keygen /secure/offline/oldletters-backup.key
node scripts/encrypted-backup.mjs backup /secure/mongo-tools.yml oldletters /secure/oldletters-YYYY-MM-DD.olbk /secure/offline/oldletters-backup.key
node scripts/encrypted-backup.mjs verify-restore /secure/oldletters-YYYY-MM-DD.olbk oldletters oldletters_restore_check_01 /secure/offline/oldletters-backup.key
```

Replace `oldletters` with the actual database name. The destination must be a fresh local database, never Atlas. Restore verification authenticates the entire archive before running mongorestore; it temporarily writes a permission-restricted plaintext archive and removes it afterward. Run on an encrypted local disk. Compare source and restored collection counts, verify representative records (including previously encrypted data) in the isolated database, and preserve the original encrypted archive unchanged. The dump is not necessarily a transactionally consistent snapshot while production writes continue; schedule a controlled maintenance window or use an Atlas snapshot if consistency is required. Test restoration using a disposable database, never production. Do not remove old keys.

## Opt-in features

- Passkeys use WebAuthn with user verification and the fixed canonical HTTPS origin. Set PASSKEY_ORIGIN only if changing the canonical domain. A passkey is not a second factor by itself; enable two-step sign-in to require password/Google/email-code plus a passkey or one-time recovery code. Verified email and fresh session are required for changing security settings. Recovery codes must be saved independently.
- Private-key letters encrypt text and up to three compressed photo enclosures in the browser, not delivery metadata or the local working draft. Paid voice/video retains its existing standard workflow; key shared separately, not recoverable. One-time reading is a distinct mode that consumes access on the first successful unseal; a lost response may prevent reopening. Neither mode prevents recipients copying content.
- Encrypted cross-device text draft sync supports manual merge or opt-in automatic sync every two minutes while the signed-in tab is open. The key stays in tab memory and is cleared on sign-out or account change. No payment or media data is synced. Concurrent writes require retry; local drafts are never intentionally overwritten. Local browser storage remains outside this encryption mode.
- Aggregate public-page analytics require new consent. No account IDs, private route URLs or content are stored in the count collection. Security rate limits and hosting logs are separate. Dashboard language setting translates navigation labels only.

- Scheduler health reports aggregate counts and heartbeat timestamps to verified administrators only. Monitoring failures do not block deliveries. No letter text, recipient details, or cron credentials appear in health responses.

## Verification before production activation

Run npm ci, npm run lint, npm test, npm run build. CI tests should use disposable MongoDB. Browser-test registration, login, two-step verification and recovery with a dedicated verified test account on the canonical domain. Do not use an existing user's account or enable their MFA on their behalf. Back up production and verify restoration before any bulk encryption migration.
