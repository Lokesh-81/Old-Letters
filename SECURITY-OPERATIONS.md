# Old Letters security operations

This release changes backend protections and client auth handling, not the design.
No production database records are deleted or rewritten automatically.

## Deployment preflight (required)

1. Ensure an independent random `SESSION_SECRET` (or `JWT_SECRET`) and `CRON_SECRET`,
   each at least 32 characters, are configured in Vercel **Production**, never with a
   public frontend prefix. Missing keys fail closed. Invalidate all pre-v2 sessions;
   users sign in again with their existing accounts. Rotate exposed/default keys.
2. Verify real Google OAuth, SMTP delivery, and both Vercel/GitHub cron secrets with
   controlled test accounts. Admin access requires a fresh, provider-verified Google
   login or email OTP session plus database role/allowlist, not password-only login.
   The current UI retains Google login; the email OTP API is available, not a new UI.
3. Review Atlas account access, least privilege, network access, existing admin identities,
   and past account-linking/QA-endpoint use. Do not presume historical data is uncompromised.
   Use Atlas backups/snapshots appropriate to the cluster tier and test restore to a
   separate isolated project/database. Record the snapshot ID securely. Never use a
   production URI for automated tests. Confirm data and GridFS counts on restore.
4. Set a separately generated 32-byte hex key in the JSON keyring
   `LETTER_ENCRYPTION_KEYS` (for example, key ID `k1`), and
   `LETTER_ENCRYPTION_ACTIVE_KEY=k1`. A single strict 64-character hex string is also accepted as k1; use JSON for rotation and retain old keys. Save an encrypted, access-controlled offline
   copy of the keyring independent of application/database credentials. Do not
   print keys, commit values, or send them by email. Retain retired keys for reads.
   Verify /api/health security configuration. Keep LETTER_ENCRYPTION_WRITE_ENABLED unset or 0 until backup and restore are verified. Then set it to 1 and redeploy. With writes enabled, new letter content, attachments,
   delivery token values, receipt fields and uploaded media use versioned AES-256-GCM
   envelopes with per-value random data keys, authenticated context and independent
   key-encryption key. This is server-managed at-rest encryption, not E2EE.
   With writes disabled, new data remains legacy-format even when the keyring is configured. Existing ciphertext stays readable. Enabling writes without a valid keyring fails closed. Once active, never remove the keyring.
5. Run `node --import tsx scripts/migrate-private-data.ts` (dry run) in a trusted
   maintenance environment with the explicit target DB name. After backup/restore
   and dry-run verification, set VERIFIED_BACKUP_REFERENCE to the recorded snapshot
   ID, set LETTER_ENCRYPTION_WRITE_ENABLED=1 in the maintenance process, and run with `--apply`. Field migration uses conditional updates, verifies
   decryptability, and never drops records. Conflicts are reported; rerun safely.
   Old GridFS files are not deleted or overwritten; they remain readable and are
   counted for a subsequent controlled copy-and-verify migration. Keep the snapshot
   for rollback. Scheduled media deletion is paused while backups are unverified;
   explicitly set MEDIA_RETENTION_ENABLED=1 after restore verification and policy review. Do not revert to an old binary after ciphertext exists.
6. Run the local test suite and CI. On production, use a disposable sender/recipient
   and non-financial test letters to verify new sessions, delivery times, OTP,
   attachment authorization, and expiration. Do not advance real user letters
   or test payments against actual money. Confirm cron and SMTP status/queues.
   Verify monitoring and alerts in the provider consoles; configure backup retention,
   log access, and incident contacts.

## Expected behavior / compatibility

- Existing DB user IDs, old passwords (except known demo credentials), letters,
  payments, recipient IDs and existing strong delivery links remain intact.
  Previously insecure bearer sessions are intentionally invalidated, not accounts.
  Prior unverified password credentials are removed when real Google identity
  proves ownership; the user can set a new password after sign-in.
- Legacy tracking/ID/hash references cannot open directly: recipient email OTP or
  original passphrase is required before reading. New links contain random 256-bit
  tokens, and expiry/revocation applies to all recipient and media paths.
- Auth/recipient OTPs are purpose-isolated and atomically single-use; old in-flight
  OTPs are accepted only for their original purpose until they expire.
- No new browser-stored session or recipient JWT; existing local draft material is
  not bulk-deleted. New working drafts are scoped to the verified account.
- Manual UPI payment verification remains; canonical fees and payment ownership
  enforced. An automated gateway needs a merchant account and signed webhook
  configuration. Do not use fabricated payment confirmations.
- Passkey registration, independent mandatory MFA, device management UI,
  external malware scanner, WAF, Atlas backups and independent key management/rotation,
  live SMTP and provider monitoring require external provisioning or deliberate
  user-visible account flows. Do not claim those are enabled just from this commit.
- Scheduled halfway, pre-arrival and arrival mail uses a bounded retry ledger with atomic leases, minimal metadata and preserved historical event markers. SMTP is not exactly-once; monitor exhausted retries, and verify real delivery. Immediate confirmation, payment and newsletter SMTP retry workflows and old GridFS migration remain separate.
- No guarantee of absolute security. Treat any prior exposed credential as
  potentially compromised; rotate, review access logs and investigate anomalous activity.

## Security regression policy

Run type checks, production build, test suite, and the new security integration
suite before merging. CI uses a disposable MongoDB service and generated test keys;
repository secrets are not needed. Production data is never used by CI.
