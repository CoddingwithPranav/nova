'use client';

import { useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Box, Clock, KeyRound, Loader2, Webhook, X, icons, type LucideIcon } from 'lucide-react';
import { credentialTypeSpec, type TemplateSummary } from '@homelab/shared';
import { api } from '@/lib/api';
import { useToast } from '@/components/ui/toast';

/**
 * The template gallery.
 *
 * Shows what each template needs *before* it is installed. Spec §15 asks for
 * templates that are easy to duplicate and modify, and what makes that true is
 * knowing which credentials to set up first rather than meeting three
 * unconfigured nodes on the canvas.
 */
export function TemplateGallery({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const queryClient = useQueryClient();

  const templates = useQuery({ queryKey: ['templates'], queryFn: api.templates.list });
  const credentials = useQuery({
    queryKey: ['credentials'],
    queryFn: () => api.credentials.list(),
  });

  const configured = new Set((credentials.data ?? []).map((entry) => entry.type));

  const install = useMutation({
    mutationFn: api.templates.install,
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ['workflows'] });
      toast.success(`Installed "${result.workflow.name}"`);
      // Straight into the editor: the next step is always to change something.
      router.push(`/automation/${result.workflow.id}`);
    },
    onError: (error: Error) => toast.error(error.message),
  });

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-ink/80 p-4 sm:p-8">
      <div className="w-full max-w-3xl overflow-hidden rounded-2xl border border-line-bright/50 bg-panel shadow-xl">
        <div className="flex items-center gap-3 border-b border-line px-4 py-3">
          <div className="flex-1">
            <h2 className="font-display text-sm font-medium text-text">Start from a template</h2>
            <p className="mt-0.5 text-xs text-text-dim">
              Each one installs as an ordinary workflow you can edit, export and re-import.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="grid size-7 shrink-0 place-items-center rounded-full text-text-faint hover:text-text"
          >
            <X className="size-4" />
          </button>
        </div>

        {templates.isLoading ? (
          <p className="px-4 py-8 text-xs text-text-faint">Loading templates…</p>
        ) : !templates.data?.length ? (
          <p className="px-4 py-8 text-xs leading-relaxed text-text-faint">
            No templates yet — the catalogue was cleared to make room for new ones. Once templates are added they show up here, ready to install.
          </p>
        ) : (
          <ul className="divide-y divide-line">
            {(templates.data ?? []).map((entry) => (
              <TemplateRow
                key={entry.id}
                template={entry}
                configured={configured}
                installing={install.isPending && install.variables === entry.id}
                onInstall={() => install.mutate(entry.id)}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function TemplateRow({
  template,
  configured,
  installing,
  onInstall,
}: {
  template: TemplateSummary;
  configured: Set<string>;
  installing: boolean;
  onInstall: () => void;
}) {
  // Resolved by name from the manifest, with a generic fallback — the same
  // rule ToolIcon follows, so a template naming an unknown icon degrades
  // rather than breaking the gallery.
  const Icon = (icons as unknown as Record<string, LucideIcon>)[template.icon] ?? Box;
  const missing = template.requiredCredentials.filter((type) => !configured.has(type));

  return (
    <li className="flex items-start gap-3 px-4 py-3">
      <span className="mt-0.5 rounded-lg border border-line-bright/50 bg-ink p-1.5 text-text-dim">
        <Icon className="size-4" />
      </span>

      <div className="min-w-0 flex-1">
        <h3 className="text-sm text-text">{template.name}</h3>
        <p className="mt-0.5 text-xs text-text-dim">{template.summary}</p>

        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
          {template.requiredCredentials.map((type) => {
            const label = credentialTypeSpec(type)?.label ?? type;
            const ready = configured.has(type);
            return (
              <span
                key={type}
                className={`inline-flex items-center gap-1 text-[11px] ${
                  ready ? 'text-text-faint' : 'text-state-cancelled'
                }`}
                title={ready ? `${label} is configured` : `${label} is not configured yet`}
              >
                <KeyRound className="size-3" />
                {label}
                {ready ? ' ✓' : ''}
              </span>
            );
          })}

          {template.recommendedCredentials.map((type) => {
            const label = credentialTypeSpec(type)?.label ?? type;
            const ready = configured.has(type);
            return (
              <span
                key={type}
                className="inline-flex items-center gap-1 text-[11px] text-text-faint"
                title={ready ? `${label} is configured` : `Optional — add ${label} to publish there too`}
              >
                <KeyRound className="size-3 opacity-60" />
                {label}
                {ready ? ' ✓' : ' (optional)'}
              </span>
            );
          })}

          {template.setup.includes('webhook') ? (
            <span className="inline-flex items-center gap-1 text-[11px] text-text-faint">
              <Webhook className="size-3" />
              Needs a webhook URL
            </span>
          ) : null}
          {template.setup.includes('schedule') ? (
            <span className="inline-flex items-center gap-1 text-[11px] text-text-faint">
              <Clock className="size-3" />
              Needs a schedule
            </span>
          ) : null}
        </div>

        {missing.length > 0 ? (
          <p className="mt-1.5 text-[11px] text-text-faint">
            You can install it now — nodes needing a credential stay unconfigured until you add one
            in Settings.
          </p>
        ) : null}
      </div>

      <button
        type="button"
        onClick={onInstall}
        disabled={installing}
        className="flex shrink-0 items-center gap-1.5 rounded-xl border border-line-bright/50 bg-ink px-3 py-1.5 text-[11px] text-text transition-colors hover:border-signal hover:text-signal disabled:opacity-40"
      >
        {installing ? <Loader2 className="size-3 animate-spin" /> : null}
        Use this
      </button>
    </li>
  );
}
