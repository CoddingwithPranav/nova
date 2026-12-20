'use client';

import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArchiveRestore,
  Download,
  FileWarning,
  Merge,
  Replace,
  Save,
  ShieldAlert,
  Trash2,
  Upload,
} from 'lucide-react';
import type { ImportReport, SettingsBackup } from '@homelab/shared';
import { api } from '@/lib/api';
import { saveJson } from '@/lib/download';
import { useToast } from '../ui/toast';

/**
 * The whole Settings page — integrations and every lab setting — backed up on
 * the lab, and moved between labs as one file.
 *
 * Snapshots are sealed on the server under the vault key, taken daily and on
 * demand, and before every restore or import, so any change made here can be
 * undone from the list below it. The file half is deliberately asymmetric:
 * exporting *with* secrets is a disclosure, so it is the second button and
 * carries a warning; importing always shows a dry run before anything is
 * written.
 */
export function BackupPanel() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);

  const [pending, setPending] = useState<{ document: unknown; name: string } | null>(null);
  const [preview, setPreview] = useState<ImportReport | null>(null);
  const [restoring, setRestoring] = useState<{ backup: SettingsBackup; report: ImportReport } | null>(null);

  const refreshAfterWrite = () => {
    void queryClient.invalidateQueries({ queryKey: ['credentials'] });
    void queryClient.invalidateQueries({ queryKey: ['lab-settings'] });
    void queryClient.invalidateQueries({ queryKey: ['settings-backups'] });
  };

  const backups = useQuery({ queryKey: ['settings-backups'], queryFn: () => api.settings.backups.list() });

  const backUpNow = useMutation({
    mutationFn: () => api.settings.backups.create(),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['settings-backups'] });
      toast.success('Backed up.');
    },
    onError: (error: unknown) => toast.error(error instanceof Error ? error.message : 'Backup failed.'),
  });

  const download = useMutation({
    mutationFn: ({ backup, includeSecrets }: { backup: SettingsBackup; includeSecrets: boolean }) =>
      api.settings.backups.document(backup.id, includeSecrets),
    onSuccess: (document, { backup, includeSecrets }) => {
      saveJson(
        document,
        `homelab-settings-${includeSecrets ? 'full' : 'redacted'}-${backup.createdAt.slice(0, 10)}.json`,
      );
    },
    onError: () => toast.error('Could not download that backup.'),
  });

  const restore = useMutation({
    mutationFn: ({ backup, mode, dryRun }: { backup: SettingsBackup; mode: 'merge' | 'overwrite'; dryRun: boolean }) =>
      api.settings.backups.restore(backup.id, mode, dryRun),
    onSuccess: (report, { backup }) => {
      if (report.dryRun) {
        setRestoring({ backup, report });
        return;
      }
      setRestoring(null);
      refreshAfterWrite();
      toast.success('Restored. The settings you had before are saved as a backup.');
    },
    onError: (error: unknown) => toast.error(error instanceof Error ? error.message : 'Restore failed.'),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.settings.backups.remove(id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['settings-backups'] }),
  });

  const exportSettings = useMutation({
    mutationFn: (includeSecrets: boolean) => api.settings.exportAll(includeSecrets),
    onSuccess: (document, includeSecrets) => {
      saveJson(
        document,
        `homelab-settings-${includeSecrets ? 'full' : 'redacted'}-${new Date().toISOString().slice(0, 10)}.json`,
      );
      if (includeSecrets) toast.info('Exported with secrets. Store the file somewhere safe.');
      else toast.success('Exported without secrets.');
    },
    onError: () => toast.error('Could not export settings.'),
  });

  const runImport = useMutation({
    mutationFn: ({ document, mode, dryRun }: { document: unknown; mode: 'merge' | 'overwrite'; dryRun: boolean }) =>
      api.settings.import(document, mode, dryRun),
    onSuccess: (report) => {
      if (report.dryRun) {
        setPreview(report);
        return;
      }
      setPreview(null);
      setPending(null);
      refreshAfterWrite();
      toast.success(
        `Imported: ${report.created} added, ${report.updated} updated, ${report.skipped} skipped. ` +
          'The settings you had before are saved as a backup.',
      );
    },
    onError: (error: unknown) => toast.error(error instanceof Error ? error.message : 'Import failed.'),
  });

  const chooseFile = async (file: File): Promise<void> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      toast.error('That file is not valid JSON.');
      return;
    }
    setPending({ document: parsed, name: file.name });
    // Straight to a dry run: seeing what a file would do is the whole point.
    runImport.mutate({ document: parsed, mode: 'merge', dryRun: true });
  };

  return (
    <div className="space-y-4">
      <section className="panel p-4">
        <div className="flex flex-wrap items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="font-display text-[15px] font-semibold text-text">Backups on this lab</h2>
            <p className="mt-1 text-xs text-text-dim">
              Integrations and every setting on this page, encrypted with the lab&apos;s own key. One
              is taken each day, and one before every restore or import, so any change here can be
              undone.
            </p>
          </div>
          <button
            type="button"
            onClick={() => backUpNow.mutate()}
            disabled={backUpNow.isPending}
            className="flex items-center gap-1.5 rounded-full border border-signal-dim bg-signal/10 px-3 py-1.5 text-xs text-signal hover:bg-signal/20 disabled:opacity-40"
          >
            <Save size={13} strokeWidth={1.75} aria-hidden />
            Back up now
          </button>
        </div>

        {backups.data && backups.data.length > 0 ? (
          <ul className="mt-3 divide-y divide-line-bright/25 rounded-2xl border border-line-bright/50">
            {backups.data.map((backup) => (
              <li key={backup.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="text-sm text-text">
                    {new Date(backup.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
                    <span className="ml-2 text-xs text-text-faint">{REASON[backup.reason]}</span>
                  </p>
                  <p className="text-xs text-text-faint">
                    {backup.credentials} integration{backup.credentials === 1 ? '' : 's'}
                    {backup.sections.length > 0 ? `, ${backup.sections.join(', ')}` : ', no custom settings'}
                  </p>
                </div>
                <RowButton
                  onClick={() => restore.mutate({ backup, mode: 'overwrite', dryRun: true })}
                  disabled={restore.isPending}
                  icon={<ArchiveRestore size={13} strokeWidth={1.75} aria-hidden />}
                >
                  Restore
                </RowButton>
                <RowButton
                  onClick={() => download.mutate({ backup, includeSecrets: false })}
                  icon={<Download size={13} strokeWidth={1.75} aria-hidden />}
                  title="Download without secrets"
                >
                  Download
                </RowButton>
                <RowButton
                  onClick={() => download.mutate({ backup, includeSecrets: true })}
                  icon={<ShieldAlert size={13} strokeWidth={1.75} aria-hidden />}
                  title="Download with API keys in plain text"
                  tone="warn"
                >
                  With secrets
                </RowButton>
                <button
                  type="button"
                  onClick={() => remove.mutate(backup.id)}
                  title="Delete this backup"
                  className="rounded-full p-1.5 text-text-faint hover:text-state-failed"
                >
                  <Trash2 size={13} aria-hidden />
                  <span className="sr-only">Delete this backup</span>
                </button>
                {restoring?.backup.id === backup.id ? (
                  <div className="basis-full">
                    <ImportPreview
                      filename={`Backup from ${new Date(backup.createdAt).toLocaleString()}`}
                      report={restoring.report}
                      busy={restore.isPending}
                      applyLabel="Restore"
                      onApply={(mode) => restore.mutate({ backup, mode, dryRun: false })}
                      onPreviewMode={(mode) => restore.mutate({ backup, mode, dryRun: true })}
                      onCancel={() => setRestoring(null)}
                    />
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-3 text-xs text-text-faint">
            {backups.isLoading ? 'Loading…' : 'No backups yet. The first daily one is taken within the hour.'}
          </p>
        )}
      </section>

      <section className="panel p-4">
        <h2 className="font-display text-[15px] font-semibold text-text">Export to a file</h2>
        <p className="mt-1 text-xs text-text-dim">
          Integrations and lab settings in one file. Accounts are named by type and name rather than
          by database id, so per-channel settings land on the right channel in another lab.
        </p>

        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => exportSettings.mutate(false)}
            disabled={exportSettings.isPending}
            className="flex items-center gap-1.5 rounded-xl border border-line-bright/50 px-3 py-1.5 text-xs text-text-dim transition-colors hover:border-signal hover:text-signal disabled:opacity-40"
          >
            <Download size={13} strokeWidth={1.75} aria-hidden />
            Export without secrets
          </button>

          <button
            type="button"
            onClick={() => exportSettings.mutate(true)}
            disabled={exportSettings.isPending}
            className="flex items-center gap-1.5 rounded-full border border-state-cancelled/40 px-3 py-1.5 text-xs text-state-cancelled transition-colors hover:border-state-cancelled disabled:opacity-40"
          >
            <ShieldAlert size={13} strokeWidth={1.75} aria-hidden />
            Export everything
          </button>
        </div>

        <p className="mt-2 flex items-start gap-1.5 text-[11px] text-state-cancelled">
          <FileWarning size={12} strokeWidth={1.75} className="mt-0.5 shrink-0" aria-hidden />
          <span>
            “Export everything” writes your API keys into the file in plain text. Store it securely,
            and prefer the redacted export for anything you will share or commit. Connected accounts
            (OAuth) travel with their app secret but never their tokens — those are tied to this
            installation, so press Connect on the other machine.
          </span>
        </p>
      </section>

      <section className="panel p-4">
        <h2 className="font-display text-[15px] font-semibold text-text">Import a file</h2>
        <p className="mt-1 text-xs text-text-dim">
          Nothing is written until you choose Merge or Overwrite below, and a backup of the current
          settings is taken first.
        </p>

        <input
          ref={fileInput}
          type="file"
          accept="application/json"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            // Cleared so choosing the same file twice still fires a change.
            event.target.value = '';
            if (file) void chooseFile(file);
          }}
        />

        <button
          type="button"
          onClick={() => fileInput.current?.click()}
          className="mt-3 flex items-center gap-1.5 rounded-xl border border-line-bright/50 px-3 py-1.5 text-xs text-text-dim transition-colors hover:border-signal hover:text-signal"
        >
          <Upload size={13} strokeWidth={1.75} aria-hidden />
          Choose a settings file
        </button>

        {pending && preview ? (
          <ImportPreview
            filename={pending.name}
            report={preview}
            busy={runImport.isPending}
            onApply={(mode) => runImport.mutate({ document: pending.document, mode, dryRun: false })}
            onPreviewMode={(mode) => runImport.mutate({ document: pending.document, mode, dryRun: true })}
            onCancel={() => {
              setPending(null);
              setPreview(null);
            }}
          />
        ) : null}
      </section>
    </div>
  );
}

const REASON: Record<SettingsBackup['reason'], string> = {
  MANUAL: 'Taken by hand',
  DAILY: 'Daily',
  BEFORE_RESTORE: 'Before a restore',
};

function RowButton({
  onClick,
  disabled,
  icon,
  title,
  tone,
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  icon: React.ReactNode;
  title?: string;
  tone?: 'warn';
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={
        tone === 'warn'
          ? 'flex items-center gap-1.5 rounded-full px-2 py-1 text-xs text-state-cancelled hover:bg-panel-raised/70 disabled:opacity-40'
          : 'flex items-center gap-1.5 rounded-full px-2 py-1 text-xs text-text-dim hover:bg-panel-raised/70 hover:text-text disabled:opacity-40'
      }
    >
      {icon}
      {children}
    </button>
  );
}

function ImportPreview({
  filename,
  report,
  busy,
  applyLabel,
  onApply,
  onPreviewMode,
  onCancel,
}: {
  filename: string;
  report: ImportReport;
  busy: boolean;
  applyLabel?: string;
  onApply: (mode: 'merge' | 'overwrite') => void;
  onPreviewMode: (mode: 'merge' | 'overwrite') => void;
  onCancel: () => void;
}) {
  const settingsSet = report.settings.filter((entry) => entry.action === 'set');
  return (
    <div className="mt-3 rounded-2xl border border-line-bright/50 bg-ink p-3">
      <p className="text-[11px] text-text-faint">
        {filename} · previewing {report.mode}
      </p>

      <ul className="mt-2 space-y-0.5 text-xs text-text-dim">
        <li>
          <span className="text-text">{report.created}</span> integrations would be added,{' '}
          <span className="text-text">{report.updated}</span> updated,{' '}
          <span className="text-text">{report.skipped}</span> left as they are
        </li>
        {report.invalid > 0 ? (
          <li className="text-state-cancelled">{report.invalid} cannot be imported</li>
        ) : null}
        <li>
          {settingsSet.length > 0 ? (
            <>
              Settings that would change: <span className="text-text">{settingsSet.map((entry) => entry.section).join(', ')}</span>
            </>
          ) : (
            'No settings would change'
          )}
        </li>
        {report.droppedRefs.length > 0 ? (
          <li className="text-state-cancelled">
            {report.droppedRefs.length} per-channel setting{report.droppedRefs.length === 1 ? '' : 's'} name an
            account this lab does not have, and would be left out
          </li>
        ) : null}
      </ul>

      {report.outcomes.length > 0 || report.settings.length > 0 ? (
        <ul className="mt-2 max-h-48 space-y-0.5 overflow-y-auto border-t border-line-bright/30 pt-2">
          {report.settings.map((entry) => (
            <li key={`setting-${entry.section}`} className="text-[11px]">
              <span className="text-text-faint">setting</span>{' '}
              <span className="text-text-dim">{entry.section}</span>{' '}
              <span className={entry.action === 'invalid' ? 'text-state-cancelled' : 'text-text-faint'}>
                — {entry.reason ?? (entry.action === 'set' ? 'would be set' : entry.action)}
              </span>
            </li>
          ))}
          {report.outcomes.map((outcome) => (
            <li key={`${outcome.type}-${outcome.name}`} className="text-[11px]">
              <span className="text-text-faint">{outcome.type}</span>{' '}
              <span className="text-text-dim">{outcome.name}</span>{' '}
              <span className={outcome.action === 'invalid' ? 'text-state-cancelled' : 'text-text-faint'}>
                — {outcome.reason ?? outcome.action}
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => (report.mode === 'merge' ? onApply('merge') : onPreviewMode('merge'))}
          className="flex items-center gap-1.5 rounded-xl border border-line-bright/50 px-3 py-1.5 text-xs text-text-dim hover:border-signal hover:text-signal disabled:opacity-40"
        >
          <Merge size={13} strokeWidth={1.75} aria-hidden />
          {report.mode === 'merge' ? `${applyLabel ?? 'Merge'} (fill gaps)` : 'Preview merge'}
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => (report.mode === 'overwrite' ? onApply('overwrite') : onPreviewMode('overwrite'))}
          className="flex items-center gap-1.5 rounded-full border border-state-cancelled/40 px-3 py-1.5 text-xs text-state-cancelled hover:border-state-cancelled disabled:opacity-40"
        >
          <Replace size={13} strokeWidth={1.75} aria-hidden />
          {report.mode === 'overwrite' ? `${applyLabel ?? 'Confirm'} (overwrite)` : 'Preview overwrite'}
        </button>

        <button
          type="button"
          onClick={onCancel}
          className="rounded-full px-2 py-1.5 text-xs text-text-faint hover:text-text"
        >
          Cancel
        </button>
      </div>

      <p className="mt-2 text-[11px] text-text-faint">
        Merge fills in what is missing and leaves what is already set alone. Overwrite replaces it
        with what the file holds. Either way, a backup of the current settings is taken first.
      </p>
    </div>
  );
}
