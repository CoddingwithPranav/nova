'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Check,
  ExternalLink,
  Loader2,
  Pencil,
  Plug,
  Plus,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react';
import {
  isPendingOAuthConnection,
  missingOAuthScopes,
  PLATFORMS,
  setupGuide,
  type CredentialDto,
  type CredentialTypeSpec,
} from '@homelab/shared';
import { api } from '@/lib/api';
import { formatRelativeTime } from '@/lib/format';
import { useConfirm } from '@/components/ui/confirm';
import { useToast } from '@/components/ui/toast';
import { accountLabel } from '@/components/fields/credential-select';
import { ProviderIcon } from './provider-icon';
import { CopyBlock, SetupGuide } from './setup-guide';

/** The credential types that are a social channel — the ones with a category. */
const SOCIAL_CREDENTIAL_TYPES = new Set(Object.values(PLATFORMS).map((platform) => platform.credentialType));

/**
 * Settings → Integrations.
 *
 * One card per provider in the catalogue, whether or not anything is configured
 * for it — so the panel answers "what can this lab connect to" as well as "what
 * has it got", and a first-time setup needs no other page.
 *
 * A stored secret is never fetched back. Editing shows the non-secret fields
 * filled in and the secret ones blank with a "leave blank to keep" note, which
 * is the only honest way to present something the server will not return.
 */
export function Integrations() {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<{ type: string; credential?: CredentialDto } | null>(null);

  const types = useQuery({ queryKey: ['credential-types'], queryFn: api.credentials.types });
  const credentials = useQuery({
    queryKey: ['credentials'],
    queryFn: () => api.credentials.list(),
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['credentials'] });
  };

  // A node's empty account picker links here with the provider named, so the
  // right card is in view and its guide open.
  const params = useSearchParams();
  const focusType = params.get('provider');
  useEffect(() => {
    if (!focusType || types.isLoading || credentials.isLoading) return;
    document.getElementById(`provider-${focusType}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [focusType, types.isLoading, credentials.isLoading]);

  if (types.isLoading || credentials.isLoading) {
    return <p className="px-4 py-6 text-xs text-text-faint">Loading integrations…</p>;
  }

  const knownTypes = new Set((types.data ?? []).map((spec) => spec.type));

  const byType = new Map<string, CredentialDto[]>();
  for (const credential of credentials.data ?? []) {
    byType.set(credential.type, [...(byType.get(credential.type) ?? []), credential]);
  }

  return (
    <div className="space-y-3">
      {/* The AI gateway is managed from its own tab (Settings → Gateway): its
          credential is seeded by the deploy and its sessions are the thing an
          operator actually touches. A card here would be a second door. */}
      {(types.data ?? [])
        .filter((spec) => spec.type !== 'api-wrapper')
        .map((spec) => (
        <ProviderCard
          key={spec.type}
          spec={spec}
          focused={spec.type === focusType}
          credentials={byType.get(spec.type) ?? []}
          onAdd={() => setEditing({ type: spec.type })}
          onEdit={(credential) => setEditing({ type: spec.type, credential })}
          onChanged={refresh}
        />
      ))}

      <OrphanedCredentials
        credentials={(credentials.data ?? []).filter(
          (credential) => !knownTypes.has(credential.type),
        )}
        onChanged={refresh}
      />

      {editing ? (
        <CredentialDialog
          spec={(types.data ?? []).find((entry) => entry.type === editing.type)!}
          credential={editing.credential}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            refresh();
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * Credentials whose provider no longer exists.
 *
 * The cards above are built from the catalogue, so a row whose type has been
 * removed — a `zai` key, after that integration was dropped — belonged to no
 * card and simply vanished from the page while staying in the vault. A stored
 * secret you cannot see is a worse outcome than an untidy list.
 */
function OrphanedCredentials({
  credentials,
  onChanged,
}: {
  credentials: CredentialDto[];
  onChanged: () => void;
}) {
  const confirm = useConfirm();
  const remove = useMutation({
    mutationFn: (id: string) => api.credentials.remove(id),
    onSuccess: onChanged,
  });

  if (credentials.length === 0) return null;

  return (
    <section className="panel border-state-cancelled/30 p-3">
      <h3 className="font-display text-sm text-text">No longer supported</h3>
      <p className="mt-0.5 text-xs text-text-dim">
        These integrations have been removed from the lab. The keys are still encrypted in the
        vault — delete them once you have revoked them at the provider.
      </p>
      <ul className="mt-2 space-y-1">
        {credentials.map((credential) => (
          <li
            key={credential.id}
            className="flex items-center gap-2 rounded-2xl border border-line-bright/50 px-2 py-1.5"
          >
            <span className="text-xs text-text">{credential.name}</span>
            <span className="eyebrow text-text-faint">{credential.type}</span>
            <button
              type="button"
              onClick={() => {
                void confirm({
                  title: `Delete "${credential.name}"?`,
                  danger: true,
                  confirmLabel: 'Delete',
                  body: 'The stored secret is destroyed. Revoke it at the provider as well.',
                }).then((confirmed) => {
                  if (confirmed) remove.mutate(credential.id);
                });
              }}
              disabled={remove.isPending}
              className="ml-auto text-[11px] text-text-dim hover:text-state-failed disabled:opacity-40"
            >
              Delete
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ProviderCard({
  spec,
  credentials,
  focused = false,
  onAdd,
  onEdit,
  onChanged,
}: {
  spec: CredentialTypeSpec;
  credentials: CredentialDto[];
  focused?: boolean;
  onAdd: () => void;
  onEdit: (credential: CredentialDto) => void;
  onChanged: () => void;
}) {
  const toast = useToast();
  // Any credential of this type carries the provider app a second account
  // needs; the first connected one is the natural source.
  const source =
    spec.auth === 'oauth2'
      ? (credentials.find((credential) => credential.metadata['connectedAt']) ?? credentials[0])
      : undefined;
  const another = useMutation({
    mutationFn: () => api.credentialsOAuth.another(source!.id),
    onSuccess: (result) => window.location.assign(result.authorizeUrl),
    onError: (error: Error) => toast.error(error.message),
  });

  return (
    <section className="panel scroll-mt-4" id={`provider-${spec.type}`}>
      <div className="flex items-start gap-3 border-b border-line-bright/30 px-4 py-3">
        <span className="mt-0.5 rounded-lg border border-line-bright/50 bg-ink p-1.5 text-text-dim">
          <ProviderIcon icon={spec.icon} />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="font-display text-[15px] font-semibold text-text">{spec.label}</h3>
          <p className="mt-0.5 text-xs text-text-dim">{spec.description}</p>
        </div>
        {spec.auth === 'external' && spec.externalSetupPath ? (
          // Connected on its own page, not here. Every field of an external
          // type is written by that page's flow, so an Add dialog would offer
          // a Name box, save a row with no token, and leave a credential that
          // fails every Test for a reason nobody can see.
          <Link
            href={spec.externalSetupPath}
            className="flex shrink-0 items-center gap-1.5 rounded-lg border border-line-bright/50 bg-ink px-2.5 py-1.5 text-[11px] text-text hover:border-signal"
          >
            <ExternalLink className="size-3" />
            Connect
          </Link>
        ) : (
          <button
            type="button"
            onClick={onAdd}
            className="flex shrink-0 items-center gap-1.5 rounded-xl border border-line-bright/50 bg-ink px-2.5 py-1.5 text-[11px] text-text hover:border-signal"
          >
            <Plus className="size-3" />
            Add
          </button>
        )}
      </div>

      {spec.auth === 'oauth2' ? <RedirectUriStrip console={setupGuide(spec.type)?.console} /> : null}

      {credentials.length === 0 ? (
        <EmptyState spec={spec} />
      ) : (
        <ul className="divide-y divide-line-bright/25">
          {credentials.map((credential) => (
            <CredentialRow
              key={credential.id}
              credential={credential}
              spec={spec}
              onEdit={() => onEdit(credential)}
              onChanged={onChanged}
            />
          ))}
        </ul>
      )}

      {/* The console walkthrough, open by default until something is connected. */}
      <SetupGuide type={spec.type} defaultOpen={credentials.length === 0 || focused} />

      {source ? (
        <div className="flex items-center justify-between gap-3 border-t border-line-bright/30 px-4 py-2.5">
          <p className="text-[11px] text-text-faint">
            Another channel or account? It reuses this app — you only sign in.
          </p>
          <button
            type="button"
            onClick={() => another.mutate()}
            disabled={another.isPending}
            className="flex shrink-0 items-center gap-1.5 rounded-xl border border-line-bright/50 bg-ink px-2.5 py-1.5 text-[11px] text-text hover:border-signal disabled:opacity-50"
          >
            <UserPlus className="size-3" />
            {another.isPending ? 'Opening…' : 'Connect another account'}
          </button>
        </div>
      ) : null}
    </section>
  );
}

function EmptyState({ spec }: { spec: CredentialTypeSpec }) {
  return (
    <div className="px-4 py-3">
      <p className="text-xs text-text-faint">Not configured.</p>
      {spec.setupSteps.length > 0 && !setupGuide(spec.type) ? (
        <ol className="mt-2 space-y-1 text-[11px] text-text-faint">
          {spec.setupSteps.map((step, index) => (
            <li key={step} className="flex gap-2">
              <span className="text-text-dim">{index + 1}.</span>
              <span>{step}</span>
            </li>
          ))}
        </ol>
      ) : null}
      {spec.docsUrl ? (
        <a
          href={spec.docsUrl}
          target="_blank"
          rel="noreferrer noopener"
          className="mt-2 inline-flex items-center gap-1 text-[11px] text-signal hover:underline"
        >
          Get a key
          <ExternalLink className="size-3" />
        </a>
      ) : null}
    </div>
  );
}

function CredentialRow({
  credential,
  spec,
  onEdit,
  onChanged,
}: {
  credential: CredentialDto;
  spec: CredentialTypeSpec;
  onEdit: () => void;
  onChanged: () => void;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const isOAuth = spec.auth === 'oauth2';

  const connect = useMutation({
    mutationFn: () => api.credentialsOAuth.start(credential.id),
    // A full-page navigation, not a popup. The provider's consent screen sets
    // its own cookies and several refuse to render in a frame; the callback
    // returns to this page regardless.
    onSuccess: (result) => window.location.assign(result.authorizeUrl),
    onError: (error: Error) => toast.error(error.message),
  });

  const test = useMutation({
    mutationFn: () => api.credentials.test(credential.id),
    onSuccess: (result) => {
      toast[result.status === 'OK' ? 'success' : 'error'](result.message);
      onChanged();
      // The probe read what the provider can run at once, but never writes
      // it: a lane the operator set to 0 on purpose must survive a Test. So
      // the suggestion is offered, and applied only on a yes.
      // Partial: a lane the probe could not judge is left as it is.
      const suggested = result.suggestedPoolLanes
        ? { ...(credential.poolLanes ?? {}), ...result.suggestedPoolLanes }
        : undefined;
      if (suggested && spec.lanes.length > 0 && !sameLanes(suggested, credential.poolLanes)) {
        void confirm({
          title: 'Apply the suggested lane slots?',
          body: `The gateway reports: ${describeLanes(spec, suggested)}. Currently: ${describeLanes(spec, credential.poolLanes)}.`,
          confirmLabel: 'Apply',
        }).then((ok) => {
          if (!ok) return;
          api.credentials
            .update(credential.id, { poolLanes: suggested })
            .then(() => {
              toast.success('Lane slots updated');
              onChanged();
            })
            .catch((error: Error) => toast.error(error.message));
        });
      }
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const remove = useMutation({
    mutationFn: () => api.credentials.remove(credential.id),
    onSuccess: (result) => {
      // Naming the affected workflows rather than silently breaking them: each
      // will show a red node the moment it is opened.
      toast[result.usedBy.length > 0 ? 'error' : 'success'](
        result.usedBy.length > 0
          ? `Deleted — still referenced by ${result.usedBy.join(', ')}`
          : 'Credential deleted',
      );
      onChanged();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  return (
    <li className="flex items-center gap-3 px-4 py-2.5">
      <StatusDot status={credential.status} />

      {credential.metadata['accountAvatarUrl'] ? (
        <img
          src={credential.metadata['accountAvatarUrl']}
          alt=""
          referrerPolicy="no-referrer"
          className="size-7 shrink-0 rounded-full border border-line-bright/50 object-cover"
        />
      ) : null}

      <div className="min-w-0 flex-1">
        <p className="truncate text-sm text-text">
          {credential.name}
          {accountLabel(credential) && accountLabel(credential) !== credential.name ? (
            <span className="ml-2 text-xs text-text-dim">{accountLabel(credential)}</span>
          ) : null}
        </p>
        <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-text-faint">
          <span className="">••••{credential.hint}</span>
          {credential.lastUsedAt ? (
            <span>used {formatRelativeTime(credential.lastUsedAt)}</span>
          ) : (
            <span>never used</span>
          )}
          {credential.lastTestError ? (
            <span className="text-state-failed">{credential.lastTestError}</span>
          ) : null}
          {spec.lanes.length > 0 ? (
            <span title="Concurrent jobs per lane">{describeLanes(spec, credential.poolLanes)}</span>
          ) : null}
          {isOAuth ? <ConnectionState credential={credential} /> : null}
        </p>
        {isOAuth && missingOAuthScopes(credential).length > 0 ? (
          <p className="mt-1 flex items-start gap-1.5 text-[11px] text-state-waiting">
            <AlertTriangle className="mt-0.5 size-3 shrink-0" />
            <span>
              Connected before this integration asked for everything it needs now — press Connect again to grant
              the rest. Until then the parts that need it{' '}
              {spec.type === 'google-youtube' ? '(reading earnings) ' : ''}are refused.
            </span>
          </p>
        ) : null}
        {isOAuth && isPendingOAuthConnection(credential) ? (
          <p className="mt-1 flex items-start gap-1.5 text-[11px] text-state-cancelled">
            <AlertTriangle className="mt-0.5 size-3 shrink-0" />
            <span>
              The provider never called back. That is almost always the redirect URI above
              missing from the OAuth client — add it exactly, then press Connect here. This row
              is reused by the next attempt; delete it if you give up.
            </span>
          </p>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {isOAuth ? (
          <button
            type="button"
            onClick={() => connect.mutate()}
            disabled={connect.isPending}
            className="rounded-xl border border-line-bright/50 px-2 py-1 text-[11px] text-text hover:border-signal disabled:opacity-50"
          >
            {connect.isPending
              ? 'Opening…'
              : credential.metadata['connectedAt']
                ? 'Reconnect'
                : 'Connect'}
          </button>
        ) : null}
        {!isOAuth || credential.metadata['connectedAt'] ? (
          <IconButton
            label="Test connection"
            onClick={() => test.mutate()}
            busy={test.isPending}
            icon={Plug}
          />
        ) : null}
        {spec.auth !== 'external' ? (
          <IconButton label="Edit" onClick={onEdit} icon={Pencil} />
        ) : null}
        <IconButton
          label="Delete"
          danger
          busy={remove.isPending}
          onClick={() => {
            void confirm({
              title: `Delete "${credential.name}"?`,
              body: 'Any workflow using it will stop until another is chosen.',
              confirmLabel: 'Delete',
              danger: true,
            }).then((ok) => {
              if (ok) remove.mutate();
            });
          }}
          icon={Trash2}
        />
      </div>
    </li>
  );
}

function StatusDot({ status }: { status: CredentialDto['status'] }) {
  const style =
    status === 'OK'
      ? { className: 'bg-state-completed', title: 'Connection tested and working' }
      : status === 'FAILED'
        ? { className: 'bg-state-failed', title: 'The last connection test failed' }
        : { className: 'bg-text-faint', title: 'Not tested yet' };

  return (
    <span className={`size-1.5 shrink-0 rounded-full ${style.className}`} title={style.title} />
  );
}

function IconButton({
  label,
  icon: Icon,
  onClick,
  busy,
  danger,
}: {
  label: string;
  icon: typeof Plug;
  onClick: () => void;
  busy?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      disabled={busy}
      className={`grid size-8 shrink-0 place-items-center rounded-full transition-colors disabled:opacity-40 ${ danger ? 'text-text-faint hover:text-state-failed' : 'text-text-faint hover:text-text' }`}
    >
      {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Icon className="size-3.5" />}
    </button>
  );
}

/**
 * Create or edit one credential.
 *
 * On edit, secret fields start blank with a note saying so. That is not a
 * limitation to apologise for — it is the visible consequence of the server
 * genuinely not being able to return them.
 */
export function CredentialDialog({
  spec,
  credential,
  onClose,
  onSaved,
}: {
  spec: CredentialTypeSpec;
  credential?: CredentialDto;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const isEdit = Boolean(credential);

  const [name, setName] = useState(credential?.name ?? '');
  // Only a social account has a category: it is the grouping on the Channels
  // scoreboard, and nothing else compares one credential against another.
  const isSocial = SOCIAL_CREDENTIAL_TYPES.has(spec.type);
  const [category, setCategory] = useState(credential?.category ?? '');
  // A pooled type defaults to one slot, so adding a second account doubles the
  // lab's throughput without the operator having to find this control first.
  const [poolSlots, setPoolSlots] = useState(credential?.poolSlots ?? (spec.pooled ? 1 : 0));
  // One slot count per lane for a type that declares them — a gateway's Flow
  // and Gemini capacities are different numbers. Starts at the type's own
  // defaults; Test suggests better from the live roster.
  const [poolLanes, setPoolLanes] = useState<Record<string, number>>(() =>
    Object.fromEntries(
      spec.lanes.map((lane) => [
        lane.name,
        credential?.poolLanes?.[lane.name] ?? credential?.poolSlots ?? lane.defaultSlots,
      ]),
    ),
  );
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      spec.fields
        .filter((field) => !field.managed)
        .map((field) => [
          field.name,
          // Non-secret values come back from the API and are prefilled. Secret
          // ones never do, so they start blank on an edit.
          field.secret ? '' : (credential?.metadata[field.name] ?? field.default ?? ''),
        ]),
    ),
  );

  const save = useMutation({
    mutationFn: () => {
      // Blank secret fields are omitted on edit, so the stored value survives —
      // which is what lets someone change an SMTP port without retyping the
      // password beside it.
      const submitted = Object.fromEntries(
        Object.entries(values).filter(([key, value]) => {
          if (!isEdit) return true;
          const field = spec.fields.find((entry) => entry.name === key);
          return !(field?.secret && value === '');
        }),
      );

      const slots = spec.pooled
        ? spec.lanes.length > 0
          ? { poolSlots, poolLanes }
          : { poolSlots }
        : {};
      // An emptied box clears the category; null is how the API spells that.
      const grouping = isSocial ? { category: category.trim() || null } : {};
      return credential
        ? api.credentials.update(credential.id, { name: name.trim(), values: submitted, ...slots, ...grouping })
        : api.credentials.create({
            name: name.trim(),
            type: spec.type,
            values: submitted,
            ...slots,
            ...(isSocial && category.trim() ? { category: category.trim() } : {}),
          });
    },
    onSuccess: () => {
      toast.success(isEdit ? 'Credential updated' : 'Credential saved');
      onSaved();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  /**
   * The fields a person fills in.
   *
   * A managed field — an OAuth access or refresh token — is written by the
   * callback and rewritten on every renewal. Rendering one as an empty input
   * invites someone to paste something into it that the next refresh silently
   * overwrites, so it is not rendered, not validated, and not submitted.
   */
  const editable = spec.fields.filter((field) => !field.managed);

  const missing = editable.filter(
    (field) => field.required && !isEdit && !values[field.name]?.trim(),
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/80 p-4">
      <div className="w-full max-w-md overflow-hidden rounded-2xl border border-line-bright/50 bg-panel shadow-xl">
        <div className="flex items-center gap-2.5 border-b border-line-bright/30 px-4 py-3">
          <ProviderIcon icon={spec.icon} />
          <h3 className="flex-1 font-display text-[15px] font-semibold text-text">
            {isEdit ? `Edit ${spec.label}` : `Add ${spec.label}`}
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="grid size-7 shrink-0 place-items-center rounded-full text-text-faint hover:text-text"
          >
            <X className="size-4" />
          </button>
        </div>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim() && missing.length === 0) save.mutate();
          }}
          className="max-h-[70vh] space-y-3 overflow-y-auto px-4 py-3"
        >
          <label className="block">
            <span className="eyebrow">Name</span>
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={`My ${spec.label} account`}
              className={FIELD_CLASS}
            />
            <span className="mt-1 block text-[11px] text-text-faint">
              How you will recognise it when a node asks for one.
            </span>
          </label>

          {isSocial ? (
            <label className="block">
              <span className="eyebrow">Category</span>
              <input
                value={category}
                onChange={(event) => setCategory(event.target.value)}
                placeholder="sabzi, cartoon, shorts…"
                maxLength={40}
                className={FIELD_CLASS}
              />
              <span className="mt-1 block text-[11px] text-text-faint">
                Groups this channel with others on the Channels scoreboard. A label only — a node still names the
                channel it posts to.
              </span>
            </label>
          ) : null}

          {spec.pooled && spec.lanes.length > 0 ? (
            <fieldset className="block">
              <span className="eyebrow">Concurrent jobs, per lane</span>
              <div className="mt-1 grid grid-cols-2 gap-2 sm:grid-cols-3">
                {spec.lanes.map((lane) => (
                  <label key={lane.name} className="block" title={lane.help}>
                    <span className="block text-[11px] text-text-muted">{lane.label}</span>
                    <input
                      type="number"
                      min={0}
                      max={16}
                      value={poolLanes[lane.name] ?? 0}
                      onChange={(event) =>
                        setPoolLanes((previous) => ({
                          ...previous,
                          [lane.name]: Math.max(0, Math.min(16, Number(event.target.value) || 0)),
                        }))
                      }
                      className={FIELD_CLASS}
                    />
                  </label>
                ))}
              </div>
              <span className="mt-1 block text-[11px] text-text-faint">
                Each lane is its own queue: a Flow render and a Gemini track run together, two Flow
                renders wait for each other. <strong>0</strong> closes a lane. After saving, press
                Test — it reads the gateway&apos;s account roster and suggests these numbers.
              </span>
            </fieldset>
          ) : spec.pooled ? (
            <label className="block">
              <span className="eyebrow">Concurrent jobs</span>
              <input
                type="number"
                min={0}
                max={16}
                value={poolSlots}
                onChange={(event) => setPoolSlots(Number(event.target.value))}
                className={FIELD_CLASS}
              />
              <span className="mt-1 block text-[11px] text-text-faint">
                How many jobs may run on this account at once. Each account with a slot is one more
                generation that can run in parallel; <strong>0</strong> takes it out of rotation
                without deleting it — useful while one account is rate limited.
              </span>
            </label>
          ) : null}

          {editable.map((field) => (
            <label key={field.name} className="block">
              <span className="eyebrow">
                {field.label}
                {field.required ? <span className="text-state-failed"> *</span> : null}
              </span>

              {field.options ? (
                <select
                  value={values[field.name] ?? ''}
                  onChange={(event) =>
                    setValues((previous) => ({ ...previous, [field.name]: event.target.value }))
                  }
                  className={FIELD_CLASS}
                >
                  {field.options.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type={field.secret ? 'password' : 'text'}
                  value={values[field.name] ?? ''}
                  autoComplete={field.secret ? 'new-password' : 'off'}
                  placeholder={
                    field.secret && isEdit
                      ? 'Leave blank to keep the stored value'
                      : field.placeholder
                  }
                  onChange={(event) =>
                    setValues((previous) => ({ ...previous, [field.name]: event.target.value }))
                  }
                  className={`${FIELD_CLASS} ${field.secret ? '' : ''}`}
                />
              )}

              {field.help ? (
                <span className="mt-1 block text-[11px] text-text-faint">{field.help}</span>
              ) : null}
            </label>
          ))}

          {spec.auth === 'oauth2' ? <RedirectUriNote /> : null}

          {spec.setupSteps.length > 0 && !isEdit ? (
            <div className="rounded-2xl border border-line-bright/50 bg-ink px-3 py-2">
              <p className="eyebrow">Setup</p>
              <ol className="mt-1.5 space-y-1 text-[11px] text-text-faint">
                {spec.setupSteps.map((step, index) => (
                  <li key={step} className="flex gap-2">
                    <span className="text-text-dim">{index + 1}.</span>
                    <span>{step}</span>
                  </li>
                ))}
              </ol>
            </div>
          ) : null}

          <p className="flex items-start gap-1.5 text-[11px] text-text-faint">
            <AlertTriangle className="mt-0.5 size-3 shrink-0" />
            Secrets are encrypted before they are stored and are never sent back to this page.
          </p>

          <div className="flex gap-2 pt-1">
            <button
              type="submit"
              disabled={save.isPending || !name.trim() || missing.length > 0}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-full bg-signal px-4 py-2 text-xs font-medium text-ink transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {save.isPending ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Check className="size-3.5" />
              )}
              {isEdit ? 'Save changes' : 'Save credential'}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-line-bright/50 px-4 py-2 text-xs text-text-dim hover:text-text"
            >
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

const FIELD_CLASS =
  'mt-1.5 w-full rounded-xl border border-line-bright/50 bg-ink px-3 py-2 text-sm text-text placeholder:text-text-faint focus:border-signal focus:outline-none';

/**
 * What an OAuth credential's grant currently looks like.
 *
 * Shows the granted scopes rather than the token's expiry, because the expiry
 * is renewed automatically on every use and is therefore never the thing an
 * operator needs to act on — whereas a grant narrower than the node requires
 * is, and it is otherwise invisible until a publish fails.
 */
function ConnectionState({ credential }: { credential: CredentialDto }) {
  const connectedAt = credential.metadata['connectedAt'];
  if (!connectedAt) return <span className="text-state-failed">not connected</span>;

  const scopes = (credential.metadata['scope'] ?? '')
    // Google separates scopes with spaces; Meta joins them with commas — and
    // five Instagram permissions joined with commas is one unbreakable word
    // that ran out of the card.
    .split(/[\s,]+/)
    .filter(Boolean)
    // The interesting half of a Google scope URL is its last path segment.
    .map((scope) => scope.replace(/^.*\//, ''));

  return (
    <>
      <span>connected {formatRelativeTime(connectedAt)}</span>
      {scopes.length > 0 ? (
        <span className="flex min-w-0 flex-wrap gap-1" title={credential.metadata['scope']}>
          {scopes.map((scope) => (
            <span key={scope} className="break-all rounded-lg border border-line-bright/50 px-1 font-code text-[10px]">
              {scope}
            </span>
          ))}
        </span>
      ) : null}
    </>
  );
}

/**
 * The callback URL the provider must be told about.
 *
 * Shown here rather than documented, because it is derived from where this API
 * actually answers and a value copied out of a doc page is a value that is
 * wrong the first time someone changes a port. A mismatch fails at the
 * provider with an error naming neither side, so it is worth making
 * copy-pasteable at the moment it is needed.
 */
function RedirectUriNote() {
  const uri = useQuery({
    queryKey: ['oauth-redirect-uri'],
    queryFn: api.credentialsOAuth.redirectUri,
    staleTime: Number.POSITIVE_INFINITY,
  });

  return (
    <div className="rounded-2xl border border-line-bright/50 bg-ink/30 px-3 py-2">
      <span className="eyebrow">Authorised redirect URI</span>
      <p className="mt-1 break-all font-code text-[11px] text-text">
        {uri.data?.redirectUri ?? '…'}
      </p>
      <p className="mt-1 text-[11px] text-text-faint">
        Add this to the OAuth client in the provider&apos;s console, exactly as shown.
      </p>
    </div>
  );
}

/**
 * The same value, on the provider card itself, where a failed Connect lands.
 *
 * The guide below carries it too, but collapsed to "0/6" once a row exists —
 * and a mismatch is refused on the provider's page ("Error 400:
 * redirect_uri_mismatch"), before the lab is ever called, so nothing here can
 * report it. The one thing the person can check has to be in front of them.
 */
function RedirectUriStrip({ console: consoleName }: { console?: string }) {
  const uri = useQuery({
    queryKey: ['oauth-redirect-uri'],
    queryFn: api.credentialsOAuth.redirectUri,
    staleTime: Number.POSITIVE_INFINITY,
  });

  return (
    <div className="border-b border-line-bright/30 px-4 py-2.5">
      <p className="text-[11px] text-text-dim">
        <span className="eyebrow">Authorised redirect URI</span>
        <span className="ml-2">
          — must be on the OAuth client in the {consoleName ?? 'provider console'}, character for
          character. "Error 400: redirect_uri_mismatch" at sign-in means it is not.
        </span>
      </p>
      <CopyBlock value={uri.data?.redirectUri ?? '…'} />
    </div>
  );
}

/** "Gemini 2 · Flow 1 · ChatGPT 1", in the spec's own lane order. */
function describeLanes(
  spec: CredentialTypeSpec,
  lanes: Record<string, number> | null | undefined,
): string {
  return spec.lanes
    .map((lane) => `${lane.label} ${lanes?.[lane.name] ?? lane.defaultSlots}`)
    .join(' · ');
}

function sameLanes(
  left: Record<string, number>,
  right: Record<string, number> | null | undefined,
): boolean {
  if (!right) return false;
  const names = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const name of names) if ((left[name] ?? 0) !== (right[name] ?? 0)) return false;
  return true;
}
