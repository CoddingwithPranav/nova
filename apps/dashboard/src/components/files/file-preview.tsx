'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { Download, Maximize2, Minus, Plus, RotateCcw } from 'lucide-react';
import { TEXT_PREVIEW_MAX_BYTES, previewKindFor, type ArtifactListItem } from '@homelab/shared';
import { api } from '@/lib/api';
import { AudioPlayer } from '@/components/ui/audio-player';
import { formatBytes } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { FileGlyph } from './file-icon';
import { SaveAppPrompt } from '@/components/apps/save-app-prompt';
import { HtmlPreview, isHtml } from '../ui/html-preview';

/**
 * The preview dispatcher.
 *
 * Every viewer here is the browser's own: an `<img>`, a `<video>`, an
 * `<audio>`, and the built-in PDF reader. That is a deliberate choice — a PDF
 * library and a syntax highlighter would together outweigh the rest of this
 * dashboard, and the platform versions already handle pagination, zoom,
 * scrubbing and codecs better than a bundled reimplementation would.
 */
export function FilePreview({
  artifact,
  onDownload,
}: {
  artifact: ArtifactListItem;
  onDownload: () => void;
}) {
  const kind = previewKindFor(artifact.mimeType, artifact.filename);
  if (isHtml(artifact.mimeType, artifact.filename)) {
    return (
      <>
        <HtmlPreview artifactId={artifact.id} title={artifact.filename} className="h-[70vh] w-full border-0 bg-ink" />
        <SaveAppPrompt artifact={artifact} />
      </>
    );
  }

  switch (kind) {
    case 'image':
      return <ImagePreview artifact={artifact} />;
    case 'video':
      return <VideoPreview artifact={artifact} />;
    case 'audio':
      return <AudioPreview artifact={artifact} />;
    case 'pdf':
      return <PdfPreview artifact={artifact} onDownload={onDownload} />;
    case 'text':
      return <TextPreview artifact={artifact} />;
    default:
      return <NoPreview artifact={artifact} onDownload={onDownload} />;
  }
}

// ─── Image ───────────────────────────────────────────────────────────────────

const ZOOM_STEPS = [0.5, 0.75, 1, 1.5, 2, 3, 4] as const;

function ImagePreview({ artifact }: { artifact: ArtifactListItem }) {
  const [zoomIndex, setZoomIndex] = useState(2);
  const [failed, setFailed] = useState(false);
  const frame = useRef<HTMLDivElement>(null);
  const zoom = ZOOM_STEPS[zoomIndex]!;

  const goFullscreen = useCallback(() => {
    void frame.current?.requestFullscreen?.().catch(() => {
      // Fullscreen is refused outside a user gesture or in an iframe; the
      // preview is still perfectly usable at this size.
    });
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === '+' || event.key === '=') {
        setZoomIndex((index) => Math.min(index + 1, ZOOM_STEPS.length - 1));
      } else if (event.key === '-') {
        setZoomIndex((index) => Math.max(index - 1, 0));
      } else if (event.key === '0') {
        setZoomIndex(2);
      } else if (event.key.toLowerCase() === 'f') {
        goFullscreen();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [goFullscreen]);

  if (failed) {
    return <PreviewError message="The image could not be decoded." />;
  }

  return (
    <div className="flex h-full flex-col">
      <div
        ref={frame}
        className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-ink p-4"
      >
        {/*
          A plain <img>: the bytes come from the authenticated API route, which
          next/image cannot fetch with credentials.
        */}
        <img
          src={api.artifacts.contentUrl(artifact.id)}
          alt={artifact.filename}
          onError={() => setFailed(true)}
          style={{ transform: `scale(${zoom})` }}
          className="max-h-full max-w-full origin-center object-contain transition-transform"
        />
      </div>

      <PreviewToolbar>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setZoomIndex((index) => Math.max(index - 1, 0))}
          disabled={zoomIndex === 0}
          aria-label="Zoom out"
          icon={<Minus size={13} strokeWidth={1.75} />}
        />
        <span className="tabular w-12 text-center text-[11px] text-text-dim">
          {Math.round(zoom * 100)}%
        </span>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setZoomIndex((index) => Math.min(index + 1, ZOOM_STEPS.length - 1))}
          disabled={zoomIndex === ZOOM_STEPS.length - 1}
          aria-label="Zoom in"
          icon={<Plus size={13} strokeWidth={1.75} />}
        />
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setZoomIndex(2)}
          aria-label="Reset zoom"
          icon={<RotateCcw size={13} strokeWidth={1.75} />}
        />
        <Button
          size="sm"
          variant="ghost"
          onClick={goFullscreen}
          aria-label="Fullscreen"
          icon={<Maximize2 size={13} strokeWidth={1.75} />}
        />
        <span className="eyebrow ml-auto hidden sm:inline">+ − 0 · F for fullscreen</span>
      </PreviewToolbar>
    </div>
  );
}

// ─── Video and audio ─────────────────────────────────────────────────────────

function VideoPreview({ artifact }: { artifact: ArtifactListItem }) {
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <PreviewError message="This browser has no decoder for that video format. Download it to play locally." />
    );
  }

  return (
    <div className="flex items-center justify-center bg-ink p-4">
      {/*
        `preload="metadata"` fetches only the header. Seeking then works off
        the content route's Range support rather than re-downloading the file.
      */}
      <video
        key={artifact.id}
        src={api.artifacts.contentUrl(artifact.id)}
        controls
        preload="metadata"
        onError={() => setFailed(true)}
        className="max-h-[70vh] w-full"
      />
    </div>
  );
}

function AudioPreview({ artifact }: { artifact: ArtifactListItem }) {
  const [duration, setDuration] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <PreviewError message="This browser has no decoder for that audio format. Download it to play locally." />
    );
  }

  return (
    <div className="flex flex-col items-center gap-4 px-4 py-10">
      <FileGlyph
        filename={artifact.filename}
        mimeType={artifact.mimeType}
        kind={artifact.kind}
        size={40}
      />
      <AudioPlayer
        key={artifact.id}
        src={api.artifacts.contentUrl(artifact.id)}
        preload="metadata"
        onLoadedMetadata={setDuration}
        onError={() => setFailed(true)}
        className="w-full max-w-md"
      />
      <p className="tabular text-[11px] text-text-faint">
        {duration !== null && Number.isFinite(duration)
          ? `${formatClock(duration)} · ${formatBytes(artifact.bytes)}`
          : formatBytes(artifact.bytes)}
      </p>
    </div>
  );
}

function formatClock(seconds: number): string {
  const total = Math.round(seconds);
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  if (minutes < 60) return `${minutes}:${String(rest).padStart(2, '0')}`;
  const hours = Math.floor(minutes / 60);
  return `${hours}:${String(minutes % 60).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

// ─── PDF ─────────────────────────────────────────────────────────────────────

/**
 * The browser's own PDF viewer, fed from a blob.
 *
 * A cross-origin URL inside `<object>` does not reliably carry the session
 * cookie, so the bytes are fetched with credentials first and handed over as a
 * same-origin blob. Pagination, zoom and text selection all come from the
 * viewer that is already installed.
 */
function PdfPreview({
  artifact,
  onDownload,
}: {
  artifact: ArtifactListItem;
  onDownload: () => void;
}) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let url: string | null = null;
    let cancelled = false;

    void api.artifacts
      .blob(artifact.id)
      .then((blob) => {
        if (cancelled) return;
        // The stored type may be generic; the viewer needs the real one.
        url = URL.createObjectURL(blob.slice(0, blob.size, 'application/pdf'));
        setBlobUrl(url);
      })
      .catch((cause: unknown) => {
        if (!cancelled)
          setError(cause instanceof Error ? cause.message : 'Could not load the PDF.');
      });

    return () => {
      cancelled = true;
      // Blob URLs are held by the document until revoked; leaving them behind
      // pins the whole file in memory for the life of the tab.
      if (url) URL.revokeObjectURL(url);
    };
  }, [artifact.id]);

  if (error) return <PreviewError message={error} />;
  if (!blobUrl) return <Skeleton className="m-4 h-[70vh]" />;

  return (
    <object data={blobUrl} type="application/pdf" className="h-[70vh] w-full bg-ink">
      <div className="flex flex-col items-center gap-3 px-4 py-10 text-center">
        <p className="text-sm text-text-dim">This browser has no built-in PDF viewer.</p>
        <Button
          variant="primary"
          onClick={onDownload}
          icon={<Download size={13} strokeWidth={1.75} />}
        >
          Download
        </Button>
      </div>
    </object>
  );
}

// ─── Text ────────────────────────────────────────────────────────────────────

function TextPreview({ artifact }: { artifact: ArtifactListItem }) {
  const preview = useQuery({
    queryKey: ['artifact-text', artifact.id],
    queryFn: () => api.artifacts.textPreview(artifact.id, TEXT_PREVIEW_MAX_BYTES),
    staleTime: Infinity,
  });

  if (preview.isPending) return <Skeleton className="m-4 h-64" />;
  if (preview.isError) {
    return (
      <PreviewError
        message={
          preview.error instanceof Error ? preview.error.message : 'Could not read the file.'
        }
      />
    );
  }

  const lines = preview.data.text.split('\n');

  return (
    <div>
      {preview.data.truncated ? (
        <p className="border-b border-line bg-panel-raised px-4 py-2 text-[11px] text-text-dim">
          Showing the first {formatBytes(TEXT_PREVIEW_MAX_BYTES)} of{' '}
          {formatBytes(preview.data.total)}. Download the file to read all of it.
        </p>
      ) : null}

      <div className="overflow-auto bg-ink">
        <pre className="min-w-full text-[12px] leading-[1.6]">
          <code className="grid grid-cols-[auto_1fr] font-code">
            {lines.map((line, index) => (
              // Lines have no stable identity, and the list is never reordered.
              <span key={index} className="contents">
                <span className="tabular sticky left-0 select-none bg-ink px-3 text-right text-text-faint">
                  {index + 1}
                </span>
                <span className="whitespace-pre pr-4 text-text">{line || ' '}</span>
              </span>
            ))}
          </code>
        </pre>
      </div>
    </div>
  );
}

// ─── Everything else ─────────────────────────────────────────────────────────

function NoPreview({
  artifact,
  onDownload,
}: {
  artifact: ArtifactListItem;
  onDownload: () => void;
}) {
  return (
    <div className="flex flex-col items-center gap-3 px-4 py-12 text-center">
      <FileGlyph
        filename={artifact.filename}
        mimeType={artifact.mimeType}
        kind={artifact.kind}
        size={40}
      />
      <div>
        <p className="text-sm text-text">{artifact.filename}</p>
        <p className="eyebrow mt-1">
          {artifact.mimeType} · {formatBytes(artifact.bytes)}
        </p>
      </div>
      <p className="max-w-sm text-xs text-text-faint">
        There is no in-browser viewer for this type. The file is intact — download it to open it
        locally.
      </p>
      <Button
        variant="primary"
        onClick={onDownload}
        icon={<Download size={13} strokeWidth={1.75} />}
      >
        Download
      </Button>
    </div>
  );
}

// ─── Shared chrome ───────────────────────────────────────────────────────────

function PreviewToolbar({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex shrink-0 items-center gap-1 border-t border-line px-3 py-2">
      {children}
    </div>
  );
}

function PreviewError({ message }: { message: string }) {
  return (
    <div className={clsx('px-4 py-10 text-center')}>
      <p className="text-sm text-state-failed">{message}</p>
    </div>
  );
}
