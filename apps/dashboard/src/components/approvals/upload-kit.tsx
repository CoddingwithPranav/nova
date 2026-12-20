'use client';

import { useState } from 'react';
import clsx from 'clsx';
import { Check, Copy, Download } from 'lucide-react';
import { KIT_PLATFORM_LABELS, kitEntryText, type UploadKit, type UploadKitEntry } from '@homelab/shared';
import { api } from '@/lib/api';

/**
 * What to paste where, for a person who posts by hand (docs/upload-kit.md).
 *
 * One tab per platform; every field has its own copy button, and "Copy all"
 * gives the whole post as one block. The files are the ones this platform
 * gets — a thumbnail for YouTube, a 4:5 picture for Instagram — downloadable
 * from here so posting is copy, download, open the app, paste.
 */
export function UploadKitCard({ kit }: { kit: UploadKit }) {
  const [active, setActive] = useState(0);
  const entry = kit[Math.min(active, kit.length - 1)];
  if (!entry) return null;

  return (
    <div className="border-b border-line px-4 py-3">
      <div className="mb-3 flex flex-wrap items-center gap-1.5">
        <span className="mr-1 text-[11px] uppercase tracking-wide text-text-faint">Upload kit</span>
        {kit.map((item, index) => (
          <button
            key={`${item.platform}-${index}`}
            type="button"
            onClick={() => setActive(index)}
            className={clsx(
              'rounded-full border px-2.5 py-0.5 text-[11px]',
              index === active ? 'border-signal bg-signal/10 text-signal' : 'border-line text-text-dim hover:text-text',
            )}
          >
            {KIT_PLATFORM_LABELS[item.platform]}
          </button>
        ))}
        <CopyButton text={kitEntryText(entry)} label="Copy all" className="ml-auto" />
      </div>
      <KitEntry entry={entry} />
    </div>
  );
}

function KitEntry({ entry }: { entry: UploadKitEntry }) {
  const hashtags = entry.hashtags?.map((tag) => (tag.startsWith('#') ? tag : `#${tag}`)).join(' ');
  return (
    <div className="space-y-2.5">
      {entry.title ? <Field label="Title" text={entry.title} /> : null}
      {entry.caption ? <Field label="Caption" text={entry.caption} multiline /> : null}
      {entry.description && entry.description !== entry.caption ? <Field label="Description" text={entry.description} multiline /> : null}
      {hashtags ? <Field label="Hashtags" text={hashtags} /> : null}
      {entry.tags?.length ? <Field label="Tags" text={entry.tags.join(', ')} /> : null}
      {entry.link ? <Field label="Link" text={entry.link} /> : null}
      {entry.settings && Object.keys(entry.settings).length > 0 ? (
        <div>
          <p className="mb-1 text-[11px] text-text-faint">Settings to choose</p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
            {Object.entries(entry.settings).map(([key, value]) => (
              <div key={key} className="contents">
                <dt className="text-text-faint">{key}</dt>
                <dd className="text-text">{value}</dd>
              </div>
            ))}
          </dl>
        </div>
      ) : null}
      {entry.files?.length ? (
        <div className="flex flex-wrap gap-2">
          {entry.files.map((id, index) => (
            <a
              key={id}
              href={api.artifacts.contentUrl(id, true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line-bright/50 px-2 py-1 text-[11px] text-text-dim hover:border-signal hover:text-signal"
            >
              <Download className="h-3 w-3" />
              {index === 0 ? 'Download the file to post' : `File ${index + 1}`}
            </a>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function Field({ label, text, multiline = false }: { label: string; text: string; multiline?: boolean }) {
  return (
    <div>
      <div className="mb-0.5 flex items-center justify-between gap-2">
        <span className="text-[11px] text-text-faint">
          {label} <span className="text-text-faint/70">· {text.length}</span>
        </span>
        <CopyButton text={text} label="Copy" />
      </div>
      <p className={clsx('rounded-lg border border-line-bright/50 bg-ink px-2.5 py-1.5 text-xs text-text', multiline ? 'max-h-40 overflow-auto whitespace-pre-wrap' : 'truncate')}>
        {text}
      </p>
    </div>
  );
}

function CopyButton({ text, label, className }: { text: string; label: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
      className={clsx('inline-flex items-center gap-1 text-[11px] text-text-dim hover:text-signal', className)}
    >
      {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
      {copied ? 'Copied' : label}
    </button>
  );
}
