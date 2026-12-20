import {
  Activity,
  AppWindow,
  Bell,
  Boxes,
  Clapperboard,
  FolderOpen,
  LayoutGrid,
  Orbit,
  ScrollText,
  Settings,
  Share2,
  Sparkles,
  SquareKanban,
  SquareTerminal,
  TrendingUp,
  UserCheck,
  Workflow,
} from 'lucide-react';

export interface NavItem {
  href: string;
  label: string;
  icon: typeof LayoutGrid;
}

/**
 * Grouped by what you are doing, not by which service serves it: building
 * (tools, automation), watching (runs, jobs, system, logs), and everything
 * else.
 */
const ALL_NAV: NavItem[] = [
  { href: '/', label: 'Overview', icon: LayoutGrid },
  // Ideas lives under Social now, reached via the tab switcher in that
  // page's header rather than its own sidebar entry — they're one
  // destination (research → review it → see how it did).
  { href: '/social', label: 'Social', icon: TrendingUp },
  { href: '/tools', label: 'Tools', icon: Boxes },
  { href: '/workboard', label: 'Workboard', icon: SquareKanban },
  { href: '/momentum', label: 'Momentum', icon: Sparkles },
  { href: '/apps', label: 'Apps', icon: AppWindow },
  { href: '/editor', label: 'Editor', icon: Clapperboard },
  { href: '/antigravity', label: 'Antigravity', icon: Orbit },
  { href: '/coding-agents', label: 'Coding agents', icon: SquareTerminal },
  { href: '/automation', label: 'Automation', icon: Share2 },
  { href: '/runs', label: 'Runs', icon: Workflow },
  { href: '/approvals', label: 'Approvals', icon: UserCheck },
  { href: '/notifications', label: 'Notifications', icon: Bell },
  { href: '/jobs', label: 'Jobs', icon: Activity },
  { href: '/logs', label: 'Logs', icon: ScrollText },
  { href: '/files', label: 'Files', icon: FolderOpen },
  { href: '/settings', label: 'Settings', icon: Settings },
];

/** Pages a public demo build hides: they manage accounts and keys (see next.config.ts). */
const DEMO_HIDDEN = new Set(['/settings', '/antigravity', '/coding-agents']);

export const NAV: NavItem[] =
  process.env.NEXT_PUBLIC_DEMO_MODE === 'true'
    ? ALL_NAV.filter((item) => !DEMO_HIDDEN.has(item.href))
    : ALL_NAV;
