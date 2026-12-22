const zone = () => process.env.TZ_NAME ?? 'Asia/Kolkata';

export const when = (iso: string | null) =>
  iso ? new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'medium', timeZone: zone() }).format(new Date(iso)) : 'Never';

export function ago(iso: string | null) {
  if (!iso) return 'Never';
  let value = (new Date(iso).getTime() - Date.now()) / 1000;
  if (value > -45) return 'Just now';
  const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  for (const [unit, size] of [['second', 60], ['minute', 60], ['hour', 24], ['day', 30]] as const) {
    if (Math.abs(value) < size) return rtf.format(Math.round(value), unit);
    value /= size;
  }
  return rtf.format(Math.round(value), 'month');
}
