import { redirect } from 'next/navigation';

/** Performance became Social (2026-10-30); an old link or bookmark still lands. */
export default async function PerformanceRedirect({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const platform = (await searchParams)['platform'];
  redirect(typeof platform === 'string' ? `/social?platform=${encodeURIComponent(platform)}` : '/social');
}
