import { Suspense, type ReactNode } from 'react';
import { WbShell } from '@/components/wb/wb-shell';

export const metadata = { title: 'Workboard' };

export default function WorkboardLayout({ children }: { children: ReactNode }) {
  return (
    <Suspense fallback={<span className="eyebrow pulse">Opening Workboard</span>}>
      <WbShell>{children}</WbShell>
    </Suspense>
  );
}
