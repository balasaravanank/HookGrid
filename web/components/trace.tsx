import type { Delivery } from '@/lib/api';
import { Badge } from './ui';

export const STATUS = {
  pending: ['Waiting', 'amber'], in_flight: ['Sending', 'blue'], delivered: ['Delivered', 'green'], dead: ['Failed', 'red'],
} as const;

export function StatusBadge({ status }: { status: Delivery['status'] }) {
  const [label, tone] = STATUS[status];
  return <Badge tone={tone}>{label}</Badge>;
}

// one mark per allowed attempt, so a glance shows how hard a delivery had to try
export function Trace({ status, attempts }: Pick<Delivery, 'status' | 'attempts'>) {
  const used = Math.min(attempts, 8);
  return (
    <span className={`trace ${STATUS[status][1]}`} role="img" aria-label={`${used} of 8 attempts used`} title={`${used} of 8 attempts`}>
      {Array.from({ length: 8 }, (_, i) => <i key={i} className={i < used ? (i === used - 1 ? 'last' : 'used') : ''} />)}
    </span>
  );
}
