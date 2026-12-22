'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Icon, type IconName } from './icons';

export function Nav({ admin }: { admin: boolean }) {
  const path = usePathname();
  const links: [string, string, IconName][] = [
    ['/', 'Deliveries', 'activity'], ['/endpoints', 'Endpoints', 'globe'], ['/keys', 'API keys', 'key'], ['/connect', 'Connect an app', 'code'],
    ...(admin ? [['/people', 'People', 'users'] as [string, string, IconName]] : []), ['/account', 'Account', 'user'],
  ];
  return (
    <nav>
      {links.map(([href, label, icon]) => {
        const here = href === '/' ? path === '/' || path.startsWith('/deliveries') : path.startsWith(href);
        return <Link key={href} href={href} aria-current={here ? 'page' : undefined}><Icon name={icon} />{label}</Link>;
      })}
    </nav>
  );
}
