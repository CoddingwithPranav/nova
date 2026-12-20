'use client';

import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { AlertTriangle, Check, ChevronDown, Copy, ExternalLink, Info } from 'lucide-react';
import { credentialTypeSpec, setupGuide } from '@homelab/shared';
import { api } from '@/lib/api';

/**
 * The developer-console walkthrough for a credential type, inside Settings.
 *
 * Everything a person needs to do on the provider's side, in order, with the
 * lab's own redirect URI and the type's own scopes filled in and copyable —
 * so the setup is done from this page, not from a doc in the repository.
 * Ticks are remembered per browser, which is where the person doing the
 * setup is sitting.
 */
export function SetupGuide({ type, defaultOpen = false }: { type: string; defaultOpen?: boolean }) {
  const guide = setupGuide(type);
  const spec = credentialTypeSpec(type);
  const [open, setOpen] = useState(defaultOpen);
  const [done, setDone] = useState<Set<number>>(new Set());
  const storageKey = `homelab.setup.${type}`;

  const uri = useQuery({
    queryKey: ['oauth-redirect-uri'],
    queryFn: api.credentialsOAuth.redirectUri,
    staleTime: Number.POSITIVE_INFINITY,
    enabled: Boolean(guide),
  });

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(storageKey);
      if (saved) setDone(new Set(JSON.parse(saved) as number[]));
    } catch {
      // A private window; ticks simply do not persist.
    }
  }, [storageKey]);

  if (!guide || !spec) return null;

  const toggle = (index: number) => {
    const next = new Set(done);
    if (next.has(index)) next.delete(index);
    else next.add(index);
    setDone(next);
    try {
      window.localStorage.setItem(storageKey, JSON.stringify([...next]));
    } catch {
      // Same.
    }
  };

  const fill = (text: string) =>
    text
      .replace('{redirectUri}', uri.data?.redirectUri ?? '…')
      .replace('{scopes}', (spec.oauth?.scopes ?? []).join(spec.oauth?.scopeSeparator === ',' ? ', ' : '\n'));

  const complete = guide.steps.every((_, index) => done.has(index));

  return (
    <div className="border-t border-line-bright/30">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-2 px-4 py-2 text-left text-xs text-text-dim hover:text-text"
        aria-expanded={open}
      >
        <ChevronDown className={clsx('size-3.5 transition-transform', open ? 'rotate-0' : '-rotate-90')} />
        <span>
          Setting up in the {guide.console}
          <span className="ml-2 text-[11px] text-text-faint">
            {complete ? 'done' : `${done.size}/${guide.steps.length}`}
          </span>
        </span>
      </button>

      {open ? (
        <div className="space-y-3 px-4 pb-4">
          {guide.warnings.map((warning) => (
            <p
              key={warning.text}
              className={clsx(
                'flex items-start gap-2 rounded-lg border px-3 py-2 text-[11px]',
                warning.tone === 'warning'
                  ? 'border-state-cancelled/40 bg-state-cancelled/5 text-state-cancelled'
                  : 'border-line bg-ink/30 text-text-dim',
              )}
            >
              {warning.tone === 'warning' ? <AlertTriangle className="mt-0.5 size-3 shrink-0" /> : <Info className="mt-0.5 size-3 shrink-0" />}
              {warning.text}
            </p>
          ))}

          <ol className="space-y-2">
            {guide.steps.map((step, index) => {
              const checked = done.has(index);
              return (
                <li key={step.title} className={clsx('flex gap-3 rounded-2xl border px-3 py-2.5', checked ? 'border-line/60 opacity-70' : 'border-line')}>
                  <button
                    type="button"
                    onClick={() => toggle(index)}
                    aria-pressed={checked}
                    aria-label={checked ? `Mark step ${index + 1} not done` : `Mark step ${index + 1} done`}
                    className={clsx(
                      'mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border text-[10px]',
                      checked ? 'border-state-completed bg-state-completed/15 text-state-completed' : 'border-line-bright text-text-faint hover:border-signal',
                    )}
                  >
                    {checked ? <Check className="size-3" /> : index + 1}
                  </button>
                  <div className="min-w-0 flex-1">
                    <p className="text-xs text-text">{step.title}</p>
                    <p className="mt-0.5 text-[11px] text-text-dim">{step.body}</p>
                    {step.copy ? <CopyBlock value={fill(step.copy)} /> : null}
                    {step.link ? (
                      <a
                        href={step.link.url}
                        target="_blank"
                        rel="noreferrer noopener"
                        className="mt-1.5 inline-flex items-center gap-1 text-[11px] text-signal hover:underline"
                      >
                        {step.link.label}
                        <ExternalLink className="size-3" />
                      </a>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ol>

          <p className="text-[11px] text-text-faint">
            <span className="text-text-dim">Proof it works:</span> {guide.proof}
          </p>
        </div>
      ) : null}
    </div>
  );
}

export function CopyBlock({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-1.5 flex items-start gap-2 rounded-2xl border border-line-bright/50 bg-ink/40 px-2 py-1.5">
      <pre className="min-w-0 flex-1 whitespace-pre-wrap break-all font-code text-[11px] text-text">{value}</pre>
      <button
        type="button"
        onClick={() => {
          void navigator.clipboard?.writeText(value).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          });
        }}
        className="grid size-7 shrink-0 place-items-center rounded-full shrink-0 border border-line-bright/50 text-text-faint hover:border-signal hover:text-text"
        aria-label="Copy"
        title="Copy"
      >
        {copied ? <Check className="size-3 text-state-completed" /> : <Copy className="size-3" />}
      </button>
    </div>
  );
}
