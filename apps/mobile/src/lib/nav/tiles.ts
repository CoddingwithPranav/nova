/**
 * The app drawer's grid — every top-level place in the app, behind the
 * hamburger, now that there is no tab bar. Ideas and Stories are not here on
 * purpose: they open from Performance's and Review's headers, as before.
 *
 * Icons are Ionicons names, kept as plain strings so this file stays free of
 * React Native and testable.
 */
export interface DrawerTile {
  key: 'performance' | 'notifications' | 'tools' | 'files' | 'apps' | 'runs' | 'review' | 'accounts' | 'settings' | 'chats';
  label: string;
  icon: string;
  /** Where it goes; `null` for chats, which is the home screen's own drawer. */
  href: string | null;
  badge: number;
  tone: 'signal' | 'alert';
}

export function drawerTiles(counts: { waitingReviews: number; failedRuns: number; unreadNotifications?: number }): DrawerTile[] {
  const tile = (key: DrawerTile['key'], label: string, icon: string, href: string | null, badge = 0, tone: DrawerTile['tone'] = 'signal'): DrawerTile => ({
    key,
    label,
    icon,
    href,
    badge,
    tone,
  });
  return [
    tile('performance', 'Performance', 'stats-chart', '/performance'),
    tile('notifications', 'Notifications', 'notifications', '/notifications', counts.unreadNotifications ?? 0),
    tile('tools', 'Tools', 'construct', '/tools'),
    tile('files', 'Files', 'images', '/files'),
    tile('apps', 'Apps', 'apps', '/apps'),
    tile('runs', 'Runs', 'git-network', '/runs', counts.failedRuns, 'alert'),
    tile('review', 'Review', 'checkmark-done-circle', '/review', counts.waitingReviews),
    tile('accounts', 'Accounts', 'people-circle', '/accounts'),
    tile('settings', 'Settings', 'settings', '/settings'),
    tile('chats', 'Nova Chats', 'chatbubbles', null),
  ];
}

type RunStats = Partial<Record<string, number>> | undefined;

export const failedRuns = (stats: RunStats): number => stats?.FAILED ?? 0;
export const liveRuns = (stats: RunStats): number => (stats?.RUNNING ?? 0) + (stats?.QUEUED ?? 0);
