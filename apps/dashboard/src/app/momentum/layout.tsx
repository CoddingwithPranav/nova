import type { ReactNode } from 'react';
import { MoShell } from '@/components/mo/mo-shell';

export const metadata = { title: 'Momentum' };

export default function MomentumLayout({ children }: { children: ReactNode }) {
  return <MoShell>{children}</MoShell>;
}
