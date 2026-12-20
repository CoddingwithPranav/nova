'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

/**
 * The page's title, lifted into the narrow screen's top bar.
 *
 * On the phone a screen's title sits in its header, beside back and the grid
 * (`apps/mobile/src/components/layout/Header.tsx`). `PageHeader` publishes its
 * title here, and the top bar draws it below the large breakpoint, where the
 * page's own heading hides — one title, never two stacked.
 */
const PageTitleContext = createContext<{ title: string | null; set: (title: string | null) => void }>({
  title: null,
  set: () => undefined,
});

export function PageTitleProvider({ children }: { children: ReactNode }) {
  const [title, set] = useState<string | null>(null);
  return <PageTitleContext.Provider value={{ title, set }}>{children}</PageTitleContext.Provider>;
}

export function usePageTitle(): string | null {
  return useContext(PageTitleContext).title;
}

/** Publishes a title for as long as the caller is mounted. */
export function usePublishTitle(title: string): void {
  const { set } = useContext(PageTitleContext);
  useEffect(() => {
    set(title);
    return () => set(null);
  }, [title, set]);
}
