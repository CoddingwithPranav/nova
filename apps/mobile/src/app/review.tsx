import { isStoryApproval, type ApprovalDto } from '@homelab/shared';
import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import { RefreshControl, ScrollView, SectionList, StyleSheet, View } from 'react-native';

import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { Card, Chip, EmptyState, Icon, IconButton, Text } from '@/components/primitives';
import { TopicBell } from '@/components/approvals/TopicBell';
import { useApprovals } from '@/hooks/api/approvals';
import { useAccountChecks, useAccountStatus, useFlowLimits, useGatewayCredential, useRoster } from '@/hooks/api/accounts';
import { accountRows, needingCount, rowsFromStatus } from '@/lib/accounts';
import { relativeTime, untilTime } from '@/lib/format';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

/** Reviews with no topic — a workflow whose approval names none. */
const OTHER = 'Other';

/**
 * The review queue — the dashboard's Approvals page on the phone. Every run
 * parked on a Human Approval node is here, **grouped by topic** (the
 * approval's `category`: an automated Ideas topic names itself), with chips to
 * show one topic. Within a group, a node that chose *Phone app* comes first.
 * The first decision from here or the dashboard is the one kept.
 */
export default function ReviewScreen() {
  const theme = useTheme();
  const approvals = useApprovals();
  // A story waiting for its go-ahead has its own tab (Stories).
  const items = useMemo(() => (approvals.data ?? []).filter((item) => !isStoryApproval(item)), [approvals.data]);
  const [only, setOnly] = useState<string | null>(null);

  const groups = useMemo(() => {
    const byTopic = new Map<string, ApprovalDto[]>();
    for (const item of items) {
      const topic = item.category?.trim() || OTHER;
      byTopic.set(topic, [...(byTopic.get(topic) ?? []), item]);
    }
    // Named topics alphabetically, the unnamed ones last.
    return [...byTopic.entries()].sort(([a], [b]) => (a === OTHER ? 1 : b === OTHER ? -1 : a.localeCompare(b))).map(([title, data]) => ({ title, data }));
  }, [items]);
  const sections = only ? groups.filter((group) => group.title === only) : groups;

  return (
    <Screen>
      <Header
        back
        menu
        title="Review"
        subtitle={items.length === 0 ? null : `${items.length} waiting · ${groups.length} topic${groups.length === 1 ? '' : 's'}`}
        large
        right={
          <>
            <StoriesButton />
            <AccountsButton />
          </>
        }
      />
      {groups.length > 1 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: theme.spacing.lg, gap: theme.spacing.sm, paddingBottom: theme.spacing.md }} style={styles.chips}>
          <Chip label={`All ${items.length}`} selected={only === null} onPress={() => setOnly(null)} />
          {groups.map((group) => (
            <Chip key={group.title} label={`${group.title} ${group.data.length}`} selected={only === group.title} onPress={() => setOnly(only === group.title ? null : group.title)} />
          ))}
        </ScrollView>
      ) : null}
      <SectionList
        sections={sections}
        keyExtractor={(item) => item.id}
        stickySectionHeadersEnabled={false}
        contentContainerStyle={{ paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing['3xl'], gap: theme.spacing.md }}
        refreshControl={
          <RefreshControl
            refreshing={approvals.isRefetching}
            onRefresh={() => void approvals.refetch()}
            tintColor={theme.colors.signal}
            colors={[theme.colors.signal]}
            progressBackgroundColor={theme.colors.panel}
          />
        }
        ListEmptyComponent={
          approvals.isLoading ? null : approvals.isError ? (
            <EmptyState icon="cloud-offline-outline" tone="error" title="Could not load reviews" message={getErrorMessage(approvals.error)} action="Try again" onAction={() => void approvals.refetch()} />
          ) : (
            <EmptyState icon="checkmark-done-outline" title="Nothing is waiting on you" message="A run lands here when it reaches a Human Approval node." />
          )
        }
        renderSectionHeader={({ section }) =>
          groups.length > 1 || section.title !== OTHER ? (
            <View style={[styles.sectionHeader, { paddingTop: theme.spacing.md }]}>
              <Text variant="micro" color="dim" style={styles.flex}>
                {section.title.toUpperCase()}
              </Text>
              <Text variant="micro" color="faint">
                {section.data.length}
              </Text>
              {section.data.some((item) => item.provider === 'mobile') ? (
                <TopicBell topic={section.title === OTHER ? null : section.title} />
              ) : null}
            </View>
          ) : null
        }
        renderItem={({ item }) => <ReviewRow approval={item} />}
      />
    </Screen>
  );
}

/** The long stories waiting for a go-ahead (`/stories`), with how many. */
function StoriesButton() {
  const theme = useTheme();
  const waiting = (useApprovals().data ?? []).filter((approval) => isStoryApproval(approval)).length;
  return (
    <View>
      <IconButton icon={waiting > 0 ? 'book' : 'book-outline'} label={waiting > 0 ? `Stories, ${waiting} waiting` : 'Stories'} size={36} onPress={() => router.push('/stories')} />
      {waiting > 0 ? (
        <View pointerEvents="none" style={[styles.badge, { backgroundColor: theme.colors.signal }]}>
          <Text variant="caption" color="onSignal" style={styles.badgeText}>
            {waiting > 99 ? '99+' : String(waiting)}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/** The gateway accounts, with a count of the ones needing a person (docs/mobile.md, Accounts). */
function AccountsButton() {
  const theme = useTheme();
  // The same rows the Accounts screen lists, so the count cannot disagree
  // with the list — including an account a Flow run found signed out, which
  // only the roster knows until the worker's watch records it.
  const credential = useGatewayCredential();
  const roster = useRoster(credential.data);
  const limits = useFlowLimits(credential.data);
  const checks = useAccountChecks();
  const status = useAccountStatus();
  const shared = rowsFromStatus(status.data, credential.data);
  const needing = shared
    ? needingCount(shared)
    : roster.data
      ? needingCount(accountRows(roster.data, limits.data?.accounts, checks.data?.accounts))
      : (checks.data?.accounts ?? []).filter((a) => a.state === 'signed_out' || a.state === 'flagged').length;
  return (
    <Chip label={needing > 0 ? `Accounts · ${needing}` : 'Accounts'} selected={needing > 0} onPress={() => router.push('/accounts')} icon="people-outline" {...(needing > 0 ? { swatch: theme.colors.state.failed } : {})} />
  );
}

function ReviewRow({ approval }: { approval: ApprovalDto }) {
  const theme = useTheme();
  const files = approval.attachments.length;
  return (
    <Card onPress={() => router.push({ pathname: '/approval/[id]', params: { id: approval.id } })} accessibilityLabel={`Review ${approval.title}`}>
      <View style={[styles.row, { gap: theme.spacing.md }]}>
        <Icon name={approval.provider === 'mobile' ? 'phone-portrait-outline' : 'hand-left-outline'} size={22} color={theme.colors.signal} />
        <View style={styles.flex}>
          <Text variant="bodyStrong" numberOfLines={2}>
            {approval.title}
          </Text>
          <Text variant="caption" color="faint">
            waiting {relativeTime(approval.createdAt)}
            {approval.expiresAt ? ` · expires ${untilTime(approval.expiresAt)}` : ''}
            {files > 0 ? ` · ${files} file${files === 1 ? '' : 's'}` : ''}
          </Text>
        </View>
        <Icon name="chevron-forward" size={18} color={theme.colors.textDim} />
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  chips: { flexGrow: 0 },
  badge: { position: 'absolute', top: 0, right: 0, minWidth: 16, height: 16, borderRadius: 8, paddingHorizontal: 4, alignItems: 'center', justifyContent: 'center' },
  badgeText: { fontSize: 10, lineHeight: 12 },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  flex: { flex: 1, gap: 2 },
});
