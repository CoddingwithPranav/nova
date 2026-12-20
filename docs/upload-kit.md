# Upload kit: posting by hand

The operator uploads to every platform by hand. So an approval card carries
more than the files. It also carries the words and switches for each platform:
title, caption, description, tags, hashtags, the settings to choose, and the
file to post. Every field is ready to copy.

**Contract.** `uploadKitSchema` in `packages/shared/src/upload-kit.ts` is an
array of entries, one per platform. The platforms are wider than the lab's
publishers: YouTube, Instagram, Facebook, TikTok, Pinterest, X, LinkedIn,
Threads, Gumroad, Etsy, Payhip and Other.

`normaliseUploadKit` reads whatever a binding hands over:

- a kit;
- `{kit}`;
- one entry;
- a list binding of several kits, flattened one level;
- a JSON string of any of these.

An entry that does not parse is dropped, never the approval.

## Where kits come from

- **The idea node**: `kit` is built from its own captions (`kitFromIdea`).
  Every shipped content template binds `uploadKit: from(idea, 'kit')` on its
  review, so every content approval shows one. The auto-publishers still run
  on Approve; delete them from a graph to post only by hand.
- **`product.package`**: one entry per storefront, carrying the zip.
- **`product.promo`**: one entry per platform, carrying that platform's picture.

## Where kits go

- **`ApprovalRequest.kit`** (JSONB) is written when the gate parks
  (`parkForApproval`). The kit's files are merged into `attachments`, so the
  reviewer sees them, and the intermediate sweeper keeps them (ADR 0027).
- **Dashboard** (`components/approvals/upload-kit.tsx`): a tab per platform,
  a copy button per field, *Copy all*, and a download per file. The raw
  context moves into a disclosure.
- **Phone** (`components/approvals/UploadKit.tsx`): tap any field to copy it
  (`expo-clipboard`). *Share … to the app* hands the file to the share sheet,
  which sends it straight into Instagram, YouTube or TikTok, or saves it.
- **Discord**: the kit replaces the raw context, one block per platform, and
  its files are attached.
- The approval node's output carries `kit` too, for anything downstream.
