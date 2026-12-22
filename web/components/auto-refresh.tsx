'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

// reloads the data while something is still on its way
export function AutoRefresh({ seconds }: { seconds: number }) {
  const router = useRouter();
  useEffect(() => {
    const timer = setInterval(() => router.refresh(), seconds * 1000);
    return () => clearInterval(timer);
  }, [router, seconds]);
  return null;
}
