'use client';

import Link from 'next/link';
import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Plus } from 'lucide-react';
import { credentialTypeSpec, type CredentialDto } from '@homelab/shared';
import { api } from '../../lib/api';
import { SearchableSelect, type SelectOption } from './searchable-select';

/**
 * Picks a stored credential of the type the tool asked for.
 *
 * What is stored in the graph is this row's **id**, never the secret — so an
 * exported workflow carries no credential, and a workflow imported from
 * somewhere else names credentials this lab does not have rather than
 * inheriting someone else's.
 *
 * When nothing of the required type is configured, the control does not render
 * an empty dropdown and leave the operator to guess: it says which provider is
 * missing and links straight to the place that fixes it.
 */
export function CredentialSelect({
  credentialType,
  value,
  onChange,
  disabled,
}: {
  credentialType: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const spec = credentialTypeSpec(credentialType);
  const label = spec?.label ?? credentialType;

  const { data, isLoading } = useQuery({
    queryKey: ['credentials', credentialType],
    queryFn: () => api.credentials.list(credentialType),
    // The list changes only when someone visits Settings, and a stale entry
    // shows as a red node rather than a silent failure.
    staleTime: 30_000,
  });

  const credentials = data ?? [];

  // When the lab has exactly one credential of this type, choose it.
  //
  // "Which account?" has one possible answer, and leaving the field empty makes
  // every node start invalid and every model dropdown start empty — the gateway
  // credential in particular is one row that every gateway node points at. With
  // none or several it stays empty, because then the choice is real.
  //
  // Only ever fills a blank: an explicit choice, including one that now dangles,
  // is never overwritten.
  const sole = credentials.length === 1 ? credentials[0]?.id : undefined;
  useEffect(() => {
    if (!value && sole && !disabled) onChange(sole);
  }, [value, sole, disabled, onChange]);
  // A connected social account shows *whose* it is — the channel or handle the
  // provider reported at connect — because three rows named after the platform
  // are how a video lands on the wrong channel.
  const options: SelectOption[] = credentials.map((credential: CredentialDto) => ({
    value: credential.id,
    label: credential.name,
    detail:
      credential.status === 'FAILED'
        ? 'failed'
        : (accountLabel(credential) ?? credential.hint),
  }));

  if (!isLoading && credentials.length === 0) {
    return (
      <div className="mt-1.5 rounded-2xl border border-state-failed/40 bg-state-failed/5 px-3 py-2.5">
        <p className="flex items-center gap-2 text-xs text-state-failed">
          <AlertTriangle className="size-3.5 shrink-0" />
          No {label} credential is configured
        </p>
        <p className="mt-1 text-[11px] text-text-faint">This node cannot run until one exists.</p>
        <Link
          href={`/settings?tab=integrations&provider=${credentialType}`}
          className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-line-bright/50 bg-ink px-2.5 py-1 text-[11px] text-text hover:border-signal"
        >
          <Plus className="size-3" />
          Add {label} in Settings
        </Link>
      </div>
    );
  }

  const chosen = credentials.find((credential: CredentialDto) => credential.id === value);
  // A value that names nothing means the credential was deleted after this
  // workflow was saved. `validateGraph` reports the same thing as a problem, so
  // the node is already red; this explains it where the fix is.
  const dangling = Boolean(value) && !isLoading && !chosen;

  return (
    <>
      <SearchableSelect
        options={options}
        value={value}
        onChange={onChange}
        disabled={disabled}
        loading={isLoading}
        placeholder={`Search ${label} credentials…`}
        emptyLabel={`No ${label} credentials`}
      />
      {dangling ? (
        <span className="mt-1 flex items-center gap-1.5 text-[11px] text-state-failed">
          <AlertTriangle className="size-3" />
          The selected credential no longer exists — choose another.
        </span>
      ) : null}
      <Link
        href="/settings?tab=integrations"
        className="mt-1 inline-block text-[11px] text-text-faint underline-offset-2 hover:text-signal hover:underline"
      >
        Manage {label} credentials
      </Link>
    </>
  );
}

/** "Toon Lab · @toonlab" for a connected account, or nothing for an API key. */
export function accountLabel(credential: CredentialDto): string | undefined {
  const { accountName, accountHandle } = credential.metadata;
  if (!accountName && !accountHandle) return undefined;
  if (accountName && accountHandle && accountName !== accountHandle) return `${accountName} · ${accountHandle}`;
  return accountHandle ?? accountName;
}
