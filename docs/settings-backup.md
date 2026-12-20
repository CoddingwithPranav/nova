# Settings backup

**Settings → Backup** keeps copies of the whole Settings page on the lab, and
moves it between labs as one file. A copy holds:

- every integration (credential): its fields and secrets, category, and pool
  slots and lanes;
- every lab-setting section that has been set: publishing pace and order,
  platform and channel switches, storage, alerts, ideas and Nova's voice.
  Sections still on their defaults are left out, so a default stays a default
  on the other side.

## Backups on the lab

- **Daily.** The API takes a backup once a day. It checks hourly, and after a
  failure it waits a day before trying again (the last-attempt rule), rather
  than retrying every hour.
- **Back up now** takes one on demand.
- **Before every restore or import.** Any change made through this page can be
  undone from the list.
- **Kept**: seven daily backups, and the newest twenty others.

Each backup is sealed under the vault's own master key, like a credential row:
AES-256-GCM, with the backup's id as the additional authenticated data. The
lab's keys are never stored in plaintext. A backup opens only on a lab holding
the same `CREDENTIAL_MASTER_KEYS`, so to move one somewhere else, **Download**
it.

**Restore** puts the settings back *exactly*: it overwrites what the backup
holds, and resets any section the backup did not have to its default. It shows
a dry run before writing anything.

## Files

**Export without secrets** is safe to share. **Export everything** writes API
keys in plain text.

OAuth accounts (YouTube, Meta, TikTok, Drive) carry their app's client secret,
which is the same wherever the app is used, but never their tokens, which are
bound to the installation's redirect address. The other lab gets a row ready
for **Connect**.

**Import** is additive. `merge` fills in what is missing. `overwrite` replaces
what the file holds and leaves everything else alone. Both show a dry run
first.

### Accounts inside settings

Several settings are keyed by a credential **id**: per-channel posting limits,
channel switches, and the Discord account alerts post from. Ids differ between
labs, so a file carries each of these as `@credential:<type>/<name>`, the same
pair credentials are matched on. The importing lab maps each one back to its
own id. The list of where ids live is `CREDENTIAL_REFS` in
`packages/shared/src/settings-portable.ts`, and a test fails if a new
id-bearing field is missing from it.

A reference to an account the importing lab doesn't have is **dropped and
reported**, never kept as a dangling id.

Format: schema version 2 (`packages/shared/src/settings-export.ts`). A v1 file,
which held credentials only, still imports.

## Pulling the server's settings into a laptop

```bash
pnpm settings:pull              # dry run, then asks
pnpm settings:pull --yes        # apply without asking
pnpm settings:pull --overwrite  # replace what is already set locally
```

The export runs on the server over ssh, using the server's own
`INTERNAL_API_TOKEN`. The import runs against `localhost:3001` using the local
one. `export` and `import` are `@Internal()` routes, so no password is needed.

- The file lives in a 0600 temp directory that is removed on exit.
- `api-wrapper` is left alone: the server's `http://gateway:8000` means nothing
  on a laptop.
- The local settings are backed up first.

`scripts/sync-integrations.sh` still copies credentials in any direction by
signing in to both labs.
