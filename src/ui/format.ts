const UNITS = ['octets', 'Kio', 'Mio', 'Gio', 'Tio'];
const NUMBER = new Intl.NumberFormat('fr-FR', { maximumSignificantDigits: 3 });
const DATE = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'short', timeStyle: 'short' });

export function formatSize(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${NUMBER.format(value)}\u00a0${bytes < 2 ? 'octet' : UNITS[unit]}`;
}

export function formatDate(modified: number | null): string {
  return modified === null || Number.isNaN(modified) ? '' : DATE.format(modified);
}
