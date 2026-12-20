#!/bin/sh
# Prepares the artifact bucket. Idempotent: safe to run on every `up`.
#
# Everything here is a decision documented in docs/adr/0010 and docs/storage.md.
# Nothing in it deletes an object or a current version.
set -eu

MINIO_ALIAS=homelab
ENDPOINT="${MINIO_ENDPOINT:-http://minio:9000}"
BUCKET="${S3_BUCKET:-homelab-artifacts}"
NONCURRENT_EXPIRE_DAYS="${S3_NONCURRENT_EXPIRE_DAYS:-30}"

: "${MINIO_ROOT_USER:?MINIO_ROOT_USER is required}"
: "${MINIO_ROOT_PASSWORD:?MINIO_ROOT_PASSWORD is required}"
: "${S3_ACCESS_KEY_ID:?S3_ACCESS_KEY_ID is required}"
: "${S3_SECRET_ACCESS_KEY:?S3_SECRET_ACCESS_KEY is required}"

echo "→ waiting for ${ENDPOINT}"
mc alias set "$MINIO_ALIAS" "$ENDPOINT" "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null
mc ready "$MINIO_ALIAS" >/dev/null

echo "→ bucket ${BUCKET}"
mc mb --ignore-existing "$MINIO_ALIAS/$BUCKET" >/dev/null

# Versioning: a mistaken overwrite or delete stays recoverable. MinIO keeps
# whole copies rather than deltas, which the lifecycle rule below is what bounds.
echo "→ versioning"
mc version enable "$MINIO_ALIAS/$BUCKET" >/dev/null

# Object locking is deliberately NOT enabled. It would make artifacts
# undeletable for the retention period, which is the opposite of what the
# Files view needs. See docs/adr/0010.

# Lifecycle. Expires only NONCURRENT versions and delete markers — no rule here
# can remove a live artifact. Adding one that could would make this script
# capable of destroying data an operator still wanted.
#
# Imported as a whole document rather than added as a rule: import replaces the
# configuration, so re-running this cannot stack duplicate rules. (`mc` ships in
# a minimal image with no grep or awk, so "check then add" is awkward anyway.)
echo "→ lifecycle (expire noncurrent versions after ${NONCURRENT_EXPIRE_DAYS}d)"
LIFECYCLE=/tmp/homelab-lifecycle.json
cat > "$LIFECYCLE" <<LIFECYCLEJSON
{
  "Rules": [
    {
      "ID": "homelab-noncurrent",
      "Status": "Enabled",
      "Filter": { "Prefix": "" },
      "NoncurrentVersionExpiration": { "NoncurrentDays": ${NONCURRENT_EXPIRE_DAYS} },
      "Expiration": { "ExpiredObjectDeleteMarker": true }
    }
  ]
}
LIFECYCLEJSON
mc ilm rule import "$MINIO_ALIAS/$BUCKET" < "$LIFECYCLE"
rm -f "$LIFECYCLE"

# A dedicated application identity, scoped to this bucket. The apps must not
# hold the root credential: root can delete every bucket, reconfigure the
# server and mint more users, none of which the artifact code has any use for.
echo "→ application user"
POLICY=/tmp/homelab-artifacts-policy.json
cat > "$POLICY" <<POLICYJSON
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:ListBucket", "s3:GetBucketLocation", "s3:ListBucketMultipartUploads"],
      "Resource": ["arn:aws:s3:::${BUCKET}"]
    },
    {
      "Effect": "Allow",
      "Action": [
        "s3:GetObject",
        "s3:PutObject",
        "s3:DeleteObject",
        "s3:AbortMultipartUpload",
        "s3:ListMultipartUploadParts"
      ],
      "Resource": ["arn:aws:s3:::${BUCKET}/*"]
    }
  ]
}
POLICYJSON

mc admin policy create "$MINIO_ALIAS" homelab-artifacts "$POLICY" >/dev/null 2>&1 || \
  mc admin policy update "$MINIO_ALIAS" homelab-artifacts "$POLICY" >/dev/null 2>&1 || true

# `user add` also updates an existing user's secret, which makes .env the single
# source of truth: rotate the value there, re-run, and the server follows. The
# alternative — leaving an existing secret alone — silently drifts the moment
# the two are generated separately, and the failure surfaces much later as an
# authentication error from the application.
mc admin user add "$MINIO_ALIAS" "$S3_ACCESS_KEY_ID" "$S3_SECRET_ACCESS_KEY" >/dev/null
mc admin policy attach "$MINIO_ALIAS" homelab-artifacts --user "$S3_ACCESS_KEY_ID" >/dev/null 2>&1 || true

rm -f "$POLICY"
echo "✓ ${BUCKET} ready (versioning on, noncurrent expiry ${NONCURRENT_EXPIRE_DAYS}d, least-privilege user ${S3_ACCESS_KEY_ID})"
