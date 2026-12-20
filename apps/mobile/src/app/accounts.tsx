import type { ChannelPerformance } from '@homelab/shared';
import { Image } from 'expo-image';
import { router, type Href } from 'expo-router';
import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { RefreshControl, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Header } from '@/components/layout/Header';
import { useChannels } from '@/hooks/api/performance';
import { Screen } from '@/components/layout/Screen';
import { Button, Card, ConfirmModal, EmptyState, Icon, IconButton, Sheet, Text, Toggle } from '@/components/primitives';
import {
  finishSignIn,
  useAccountChecks,
  useAccountStatus,
  useCheckAccount,
  useFlowLimits,
  useGatewayCredential,
  useLiveAccounts,
  useRecoverySettings,
  useSetAccountAuto,
  useSetProviderAuto,
  useGatewayRestarting,
  useRemoveAccount,
  useRestartable,
  useRestartGateway,
  useRoster,
  useSignOutAccount,
  useClearMissing,
  useUnflag,
  useVerifyPass,
} from '@/hooks/api/accounts';
import { relativeTime } from '@/lib/format';
import {
  accountRows,
  autoChoiceOf,
  autoValueOf,
  lightOfRow,
  lightTone,
  needingCount,
  PROVIDER_LABEL,
  PROVIDER_ORDER as ORDER,
  providerSwitches,
  rowsFromStatus,
  type AccountRow as Row,
  type AutoChoice,
} from '@/lib/accounts';
import { useTheme } from '@/theme';

/** What a Check now verdict means, in the operator's words. */
const VERDICT: Record<string, string> = {
  signed_in: 'signed in',
  signed_out: 'signed out, sign in again',
  no_project: 'no Flow project',
  page: 'the page would not load',
  busy: 'busy (a browser is open or a job is running)',
  unverified: 'cannot be probed',
  error: 'could not be checked',
};

/** The three choices of an account's own Auto switch. */
const AUTO_CHOICES: Array<{ choice: AutoChoice; label: string }> = [
  { choice: 'default', label: 'Follow the provider switch' },
  { choice: 'on', label: 'Always check automatically' },
  { choice: 'off', label: 'Never check automatically' },
];

/**
 * Every account wears a light (docs/account-recovery.md): green works, yellow
 * the lab is re-checking it or waiting out a Flow bench by itself, red it needs
 * you. The rows update live from the lab's event stream while this is open.
 *
 * Every gateway account on the phone (docs/mobile.md, Accounts): ready,
 * signed out, flagged by Flow and until when, what last night's check found,
 * and clips today — the ones needing a person first. **Sign in** opens the
 * gateway's own browser on that account; **Unflag** puts a flagged Flow account
 * back once it works again. A push notification lands here.
 */
export default function AccountsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const credential = useGatewayCredential();
  const cred = credential.data ?? null;
  const roster = useRoster(cred);
  const limits = useFlowLimits(cred);
  // Each login's own YouTube channels and Facebook Pages, with their pictures —
  // what Settings → Gateway → Channels shows, under the login that holds them.
  const channels = useChannels(28);
  const channelsByLogin = useMemo(() => {
    const map = new Map<string, ChannelPerformance[]>();
    for (const channel of channels.data ?? []) {
      if (!channel.gatewayAccount) continue;
      const key = `${channel.platform === 'YOUTUBE' ? 'youtube' : channel.platform === 'FACEBOOK' ? 'facebook' : channel.platform.toLowerCase()}/${channel.gatewayAccount}`;
      map.set(key, [...(map.get(key) ?? []), channel]);
    }
    return map;
  }, [channels.data]);
  const checks = useAccountChecks();
  const status = useAccountStatus();
  const unflag = useUnflag(cred);
  const [unflagging, setUnflagging] = useState<Row | null>(null);
  const clearMissing = useClearMissing(cred);
  const [clearing, setClearing] = useState<{ row: Row; kind: string } | null>(null);
  const remove = useRemoveAccount(cred);
  const [removing, setRemoving] = useState<Row | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const verify = useVerifyPass(cred);
  const restartable = useRestartable(cred);
  const restart = useRestartGateway(cred);
  const restarting = useGatewayRestarting();
  const [confirmRestart, setConfirmRestart] = useState(false);
  const queryClient = useQueryClient();
  useLiveAccounts(true);
  const recovery = useRecoverySettings();
  const setProviderAuto = useSetProviderAuto();
  const setAccountAuto = useSetAccountAuto(cred);
  // A sign-in browser still open on the gateway — left by Back before it
  // loaded, a refresh, or a closed app. Only one may be open, so it is offered
  // back rather than left to block the next sign-in until its timer ends.
  const openSession = roster.data?.session && roster.data.session.seconds_left > 0 ? roster.data.session : null;
  const [closingSession, setClosingSession] = useState(false);
  // Check now: rows being tried, and the verdict each one got.
  const check = useCheckAccount(cred);
  const [checking, setChecking] = useState<ReadonlySet<string>>(new Set());
  const [checked, setChecked] = useState<Record<string, { ok: boolean; text: string }>>({});
  const checkNow = (row: Row) => {
    const key = `${row.provider}/${row.account}`;
    setChecking((now) => new Set(now).add(key));
    check.mutate(
      { provider: row.provider, account: row.account },
      {
        onSuccess: (result) =>
          setChecked((all) => ({ ...all, [key]: { ok: result.verdict === 'ok' || result.verdict === 'signed_in', text: result.verdict === 'ok' ? 'Checked just now — works' : result.verdict === 'signed_in' ? 'Checked just now — signed in' : `Checked just now — ${VERDICT[result.verdict] ?? result.verdict}` } })),
        onError: (error) => setChecked((all) => ({ ...all, [key]: { ok: false, text: error instanceof Error ? error.message : String(error) } })),
        onSettled: () =>
          setChecking((now) => {
            const next = new Set(now);
            next.delete(key);
            return next;
          }),
      },
    );
  };
  // Which providers share each profile: removing one removes it from all of them.
  const providersOf = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const provider of ORDER) for (const a of roster.data?.providers[provider]?.accounts ?? []) map.set(a.id, [...(map.get(a.id) ?? []), PROVIDER_LABEL[provider] ?? provider]);
    return map;
  }, [roster.data]);

  // The lab's one account status — the rows the dashboard shows — and, until
  // it answers, the same function over the three reads here.
  const rows = useMemo(
    () => rowsFromStatus(status.data, cred) ?? accountRows(roster.data, limits.data?.accounts, checks.data?.accounts, Date.now(), cred ?? ''),
    [status.data, cred, roster.data, limits.data, checks.data],
  );

  // A narrow phone gets icon buttons in the header, the subtitle under it,
  // and each card's rarer actions behind ⋯, so nothing is clipped.
  const narrow = useWindowDimensions().width < 380;
  const [more, setMore] = useState<Row | null>(null);
  const signOut = useSignOutAccount(cred);
  const [signingOut, setSigningOut] = useState<Row | null>(null);
  const needing = needingCount(rows);
  const refreshing = roster.isRefetching || limits.isRefetching || checks.isRefetching || status.isRefetching;

  return (
    <Screen>
      <Header
        back
        menu
        title="Accounts"
        right={
          narrow ? (
            <View style={[styles.row, { gap: theme.spacing.xs }]}>
              <IconButton
                icon={verify.running ? 'stop-circle-outline' : 'checkmark-done-outline'}
                label={verify.running ? 'Stop checking' : 'Check all'}
                disabled={!cred || rows.length === 0 || verify.start.isPending}
                onPress={() => (verify.running ? verify.stop.mutate() : verify.start.mutate())}
              />
              <IconButton icon="add" label="Add account" tone="signal" onPress={() => router.push('/add-account')} />
            </View>
          ) : (
            <View style={[styles.row, { gap: theme.spacing.xs }]}>
              <Button
                label={verify.running ? 'Stop' : 'Check all'}
                size="sm"
                variant="secondary"
                loading={verify.start.isPending}
                disabled={!cred || rows.length === 0}
                onPress={() => (verify.running ? verify.stop.mutate() : verify.start.mutate())}
              />
              <Button label="Add" size="sm" variant="primary" onPress={() => router.push('/add-account')} />
            </View>
          )
        }
        subtitle={!narrow && rows.length ? `${needing} need attention · ${rows.length} accounts${checks.data?.lastRunAt ? ` · night check ${relativeTime(checks.data.lastRunAt)}` : ''}` : null} />
      {narrow && rows.length ? (
        <Text variant="caption" color="faint" style={{ paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.xs }}>
          {`${needing} need attention · ${rows.length} accounts${checks.data?.lastRunAt ? ` · night check ${relativeTime(checks.data.lastRunAt)}` : ''}`}
        </Text>
      ) : null}
      <ScrollView
        contentContainerStyle={{ padding: theme.spacing.lg, gap: theme.spacing.md, paddingBottom: insets.bottom + theme.spacing['3xl'] }}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              void roster.refetch();
              void limits.refetch();
              void checks.refetch();
            }}
            tintColor={theme.colors.signal}
            colors={[theme.colors.signal]}
            progressBackgroundColor={theme.colors.panel}
          />
        }
      >
        {restarting && (roster.isError || roster.isFetching) ? (
          <EmptyState icon="refresh-outline" title="The gateway is restarting" message="Usually under a minute. This screen picks it up as soon as it answers." />
        ) : roster.isLoading || credential.isLoading ? null : !cred || roster.isError ? (
          <EmptyState
            icon="cloud-offline-outline"
            tone="error"
            title="The gateway did not answer"
            message={restartable.data?.restartable ? 'Pull to try again, or restart it.' : `Pull to try again.${restartable.data?.reason ? ` ${restartable.data.reason}` : ''}`}
            action={restartable.data?.restartable ? 'Restart gateway' : undefined}
            onAction={() => setConfirmRestart(true)}
          />
        ) : rows.length === 0 ? (
          <EmptyState icon="people-outline" title="No accounts" message="Add them from Settings → Gateway on the dashboard." />
        ) : null}
        {verify.pass ? (
          <Text variant="caption" color={verify.running ? 'dim' : 'faint'}>
            {verify.running ? `Checking ${verify.pass.done} of ${verify.pass.total} accounts…` : `Checked ${verify.pass.done} of ${verify.pass.total} accounts.`}
          </Text>
        ) : null}
        {openSession ? (
          <Card>
            <Text variant="bodyStrong">A sign-in is still open</Text>
            <Text variant="caption" color="dim">
              {`${PROVIDER_LABEL[openSession.provider] ?? openSession.provider} · ${openSession.email ?? openSession.account} — ${Math.max(1, Math.round(openSession.seconds_left / 60))} min left. Continue where you left off, or close it to save what was done.`}
            </Text>
            <View style={[styles.actions, { gap: theme.spacing.sm, marginTop: theme.spacing.md }]}>
              <Button
                label="Continue session"
                size="sm"
                variant="primary"
                onPress={() =>
                  router.push({
                    pathname: '/signin',
                    params: { provider: openSession.provider, account: openSession.account, name: openSession.email ?? openSession.account, resume: openSession.id },
                  })
                }
              />
              <Button
                label="Close it"
                size="sm"
                variant="secondary"
                loading={closingSession}
                disabled={!cred || closingSession}
                onPress={() => {
                  if (!cred) return;
                  setClosingSession(true);
                  void finishSignIn(cred, openSession.id)
                    .then(() => setNotice('Closed the open sign-in and saved it.'))
                    .catch((error: unknown) => setNotice(`Could not close the sign-in: ${error instanceof Error ? error.message : String(error)}`))
                    .finally(() => {
                      setClosingSession(false);
                      void queryClient.invalidateQueries({ queryKey: ['gateway'] });
                    });
                }}
              />
            </View>
          </Card>
        ) : null}
        {notice ? (
          <Text variant="caption" color={notice.startsWith('Could not') ? 'failed' : 'completed'}>
            {notice}
          </Text>
        ) : null}
        {rows.length ? (
          <Card>
            <Text variant="bodyStrong">Automatic checks</Text>
            <Text variant="caption" color="dim" style={{ marginBottom: theme.spacing.sm }}>
              {'An account that looks wrong is re-checked between renders. Yellow means the lab is on it; red means it needs you. Signing in stays with you.'}
            </Text>
            <View style={{ gap: theme.spacing.sm }}>
              {providerSwitches(recovery.data).map((entry) => (
                <Toggle
                  key={entry.provider}
                  label={entry.label}
                  value={entry.on}
                  disabled={setProviderAuto.isPending || recovery.isLoading}
                  onChange={(on) =>
                    setProviderAuto.mutate(
                      { provider: entry.provider, on },
                      { onError: (error) => setNotice(`Could not save the ${entry.label} switch: ${error instanceof Error ? error.message : String(error)}`) },
                    )
                  }
                />
              ))}
            </View>
          </Card>
        ) : null}
        {rows.map((row) => {
          const light = lightOfRow(row);
          const tone = lightTone(light);
          return (
          <Card key={`${row.provider}/${row.account}`}>
            <View style={[styles.row, { gap: theme.spacing.md }]}>
              <Icon
                name={light === 'green' ? 'checkmark-circle-outline' : row.state === 'flagged' ? 'flag-outline' : light === 'yellow' ? 'hourglass-outline' : 'alert-circle-outline'}
                size={22}
                color={theme.colors.state[tone]}
              />
              <View style={styles.flex}>
                <Text variant="micro" color="faint">
                  {PROVIDER_LABEL[row.provider] ?? row.provider}
                  {row.today != null ? ` · ${row.today} today` : ''}
                </Text>
                <Text variant="bodyStrong" numberOfLines={1}>
                  {row.name}
                </Text>
                <ChannelChips channels={channelsByLogin.get(`${row.provider}/${row.account}`) ?? []} />
                {row.missing.length > 0 ? (
                  <View style={[styles.actions, { gap: theme.spacing.xs }]}>
                    {row.missing.map((gap) => (
                      // Something this account cannot make — a fix for later.
                      // Tapping it says so and offers to clear it once fixed.
                      <Pressable
                        key={gap.kind}
                        onPress={() => setClearing({ row, kind: gap.kind })}
                        accessibilityLabel={`Cannot make ${gap.kind}. Tap when fixed.`}
                        style={[styles.chip, { borderColor: theme.colors.state.queued, borderRadius: theme.radius.sm }]}
                      >
                        <Icon name={MISSING_ICON[gap.kind as keyof typeof MISSING_ICON] ?? 'alert-circle-outline'} size={12} color={theme.colors.state.queued} />
                        <Text variant="micro" style={{ color: theme.colors.state.queued }}>
                          No {gap.kind} · since {relativeTime(gap.since)}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                ) : null}
                <Text variant="caption" color={light === 'green' ? 'faint' : light === 'yellow' ? 'dim' : 'failed'} numberOfLines={2}>
                  {row.note}
                </Text>
                {row.recoveryNote ? (
                  <Text variant="caption" style={{ color: theme.colors.state[tone] }} numberOfLines={2}>
                    {row.recoveryNote}
                  </Text>
                ) : null}
                {checked[`${row.provider}/${row.account}`] ? (
                  <Text variant="caption" color={checked[`${row.provider}/${row.account}`]!.ok ? 'completed' : 'failed'} numberOfLines={2}>
                    {checked[`${row.provider}/${row.account}`]!.text}
                  </Text>
                ) : null}
              </View>
            </View>
            <View style={[styles.actions, { gap: theme.spacing.sm, marginTop: theme.spacing.md }]}>
              {row.state === 'flagged' ? (
                <Button
                  label="Recover"
                  size="sm"
                  variant="primary"
                  onPress={() => router.push({ pathname: '/recover', params: { account: row.account, name: row.name, ...(row.flaggedUntil ? { until: row.flaggedUntil } : {}) } })}
                />
              ) : row.fix === 'sign_in' || row.fix === 'open_flow' ? (
                <Button
                  label={row.fix === 'open_flow' ? 'Open Flow' : 'Sign in'}
                  size="sm"
                  variant="primary"
                  onPress={() => router.push({ pathname: '/signin', params: { provider: row.fix === 'open_flow' ? 'flow' : row.provider, account: row.account, name: row.name } })}
                />
              ) : null}
              <Button
                label={checking.has(`${row.provider}/${row.account}`) ? 'Checking' : 'Check now'}
                size="sm"
                variant="secondary"
                loading={checking.has(`${row.provider}/${row.account}`)}
                onPress={() => checkNow(row)}
              />
              <View style={styles.push} />
              <IconButton icon="ellipsis-horizontal" label={`More for ${row.name}`} onPress={() => setMore(row)} />
            </View>
          </Card>
          );
        })}
      </ScrollView>
      <Sheet visible={more !== null} title={more?.name ?? ''} onClose={() => setTimeout(() => setMore(null), 0)}>
        <View style={{ gap: theme.spacing.sm }}>
          {more?.recoverable ? (
            <View style={{ gap: theme.spacing.xs }}>
              <Text variant="micro" color="faint">
                AUTOMATIC CHECKS
              </Text>
              {AUTO_CHOICES.map(({ choice, label }) => {
                const current = autoChoiceOf(more.autoOverride) === choice;
                return (
                  <Button
                    key={choice}
                    label={current ? `✓ ${label}` : label}
                    variant={current ? 'primary' : 'secondary'}
                    disabled={setAccountAuto.isPending}
                    onPress={() => {
                      const target = more;
                      setAccountAuto.mutate(
                        { provider: target.provider, account: target.account, auto: autoValueOf(choice) },
                        { onError: (error) => setNotice(`Could not save ${target.name}'s switch: ${error instanceof Error ? error.message : String(error)}`) },
                      );
                      setTimeout(() => setMore(null), 0);
                    }}
                  />
                );
              })}
            </View>
          ) : null}
          {more?.state === 'flagged' ? (
            <Button
              label="Unflag"
              variant="secondary"
              onPress={() => {
                const target = more;
                setTimeout(() => {
                  setMore(null);
                  setUnflagging(target);
                }, 0);
              }}
            />
          ) : null}
          {more ? (
            <Button
              label={`Remove from ${PROVIDER_LABEL[more.provider] ?? more.provider}`}
              variant="secondary"
              disabled={signOut.isPending}
              onPress={() => {
                const target = more;
                setTimeout(() => {
                  setMore(null);
                  setSigningOut(target);
                }, 0);
              }}
            />
          ) : null}
          <Button
            label="Delete the whole profile"
            variant="destructive"
            disabled={remove.isPending}
            onPress={() => {
              const target = more;
              setTimeout(() => {
                setMore(null);
                setRemoving(target);
              }, 0);
            }}
          />
        </View>
      </Sheet>
      <ConfirmModal
        visible={signingOut !== null}
        title={`Remove ${signingOut?.name ?? ''} from ${signingOut ? (PROVIDER_LABEL[signingOut.provider] ?? signingOut.provider) : ''}?`}
        message={
          signingOut && (signingOut.provider === 'flow' || signingOut.provider === 'gemini')
            ? 'Its Google login is deleted from the gateway. Flow and Gemini share it, so it leaves both; its ChatGPT and Qwen sign-ins stay. The gateway restarts once no video is rendering.'
            : `Its ${signingOut ? (PROVIDER_LABEL[signingOut.provider] ?? signingOut.provider) : ''} login is deleted from the gateway; the profile and its other providers stay. The gateway restarts once no video is rendering.`
        }
        confirmLabel="Remove"
        destructive
        loading={signOut.isPending}
        onCancel={() => setSigningOut(null)}
        onConfirm={() => {
          const target = signingOut;
          if (!target) return;
          signOut.mutate(
            { provider: target.provider, account: target.account },
            {
              onSuccess: (result) => setNotice(`${target.name} removed from ${result.signed_out.map((slug) => PROVIDER_LABEL[slug] ?? slug).join(' and ')}. The gateway restarts to drop it.`),
              onError: (error) => setNotice(`Could not remove ${target.name}: ${error instanceof Error ? error.message : String(error)}`),
              onSettled: () => setTimeout(() => setSigningOut(null), 0),
            },
          );
        }}
      />
      <ConfirmModal
        visible={removing !== null}
        title={`Remove ${removing?.name ?? ''}?`}
        message={
          removing
            ? `This deletes the account's whole profile on the gateway — its sign-in and cookies for ${(providersOf.get(removing.account) ?? [PROVIDER_LABEL[removing.provider] ?? removing.provider]).join(', ')}. It cannot be undone; adding it back means importing or signing in again. The gateway restarts to drop it once no video is rendering.`
            : undefined
        }
        confirmLabel="Remove for good"
        destructive
        onCancel={() => setRemoving(null)}
        onConfirm={() => {
          const target = removing;
          setRemoving(null);
          if (!target) return;
          remove.mutate(target.account, {
            onSuccess: () => setNotice(`${target.name} removed. The gateway restarts to drop it.`),
            onError: (error) => setNotice(`Could not remove ${target.name}: ${error instanceof Error ? error.message : String(error)}`),
          });
        }}
      />
      <ConfirmModal
        visible={confirmRestart}
        title="Restart the gateway?"
        message="Its browsers close and it starts again, usually within a minute. A Flow render or a sign-in open right now is interrupted; jobs go back in the queue and resume."
        confirmLabel="Restart"
        destructive
        loading={restart.isPending}
        onCancel={() => setConfirmRestart(false)}
        onConfirm={() =>
          restart.mutate(undefined, {
            onSuccess: () => setNotice('The gateway is restarting — back in under a minute.'),
            onError: (error) => setNotice(`Could not restart the gateway: ${error instanceof Error ? error.message : String(error)}`),
            onSettled: () => setConfirmRestart(false),
          })
        }
      />
      <ConfirmModal
        visible={clearing !== null}
        title={`${clearing?.row.name ?? ''} cannot make ${clearing?.kind ?? ''}`}
        message={`Its ${clearing?.kind ?? ''} tool did not run — usually the Google account is not verified 18+, or not eligible. It clears itself when the account next makes one. Fixed it already? Mark it so the lab tries it first again.`}
        confirmLabel="I fixed it"
        onCancel={() => setClearing(null)}
        onConfirm={() => {
          if (clearing) clearMissing.mutate({ account: clearing.row.account, provider: clearing.row.provider, kind: clearing.kind });
          setClearing(null);
        }}
      />
      <ConfirmModal
        visible={unflagging !== null}
        title={`Clear the flag on ${unflagging?.name ?? ''}?`}
        message="Only if it works again — sign in and make one video by hand first. Sending work to a still-flagged account deepens the flag."
        confirmLabel="Clear the flag"
        onCancel={() => setUnflagging(null)}
        onConfirm={() => {
          if (unflagging) unflag.mutate(unflagging.account);
          setUnflagging(null);
        }}
      />
    </Screen>
  );
}

/** Ionicons for what an account cannot make. */
const MISSING_ICON = { image: 'image-outline', music: 'musical-notes-outline', video: 'videocam-off-outline' } as const;

/** A login's channels or Pages: picture and name, tap to open it. */
function ChannelChips({ channels }: { channels: ChannelPerformance[] }) {
  const theme = useTheme();
  if (channels.length === 0) return null;
  return (
    <View style={[styles.actions, { gap: theme.spacing.xs, marginTop: 4 }]}>
      {channels.map((channel) => {
        return (
          <Pressable
            key={channel.credentialId}
            onPress={() => router.push(`/channel/${channel.credentialId}` as Href)}
            accessibilityRole="button"
            accessibilityLabel={`${channel.label}: details and graphs`}
            style={[styles.chip, { borderColor: theme.colors.line, borderRadius: theme.radius.sm, paddingVertical: 3 }]}
          >
            {channel.avatarUrl ? (
              <Image source={{ uri: channel.avatarUrl }} style={styles.channelAvatar} contentFit="cover" />
            ) : (
              <Icon name={channel.platform === 'YOUTUBE' ? 'logo-youtube' : 'logo-facebook'} size={14} color={theme.colors.textDim} />
            )}
            <Text variant="micro" color="dim" numberOfLines={1}>
              {channel.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  channelAvatar: { width: 18, height: 18, borderRadius: 9 },
  row: { flexDirection: 'row', alignItems: 'center' },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 4, borderWidth: 1, paddingHorizontal: 6, paddingVertical: 2 },
  // minWidth 0 lets a long name truncate instead of pushing the icon off.
  flex: { flex: 1, gap: 2, minWidth: 0 },
  // Wraps on a narrow phone rather than clipping its last button.
  actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' },
  push: { flexGrow: 1 },
});
