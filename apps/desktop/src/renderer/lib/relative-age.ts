const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const week = 7 * day;
const month = 30 * day;
const year = 365 * day;

export function formatRelativeAge(updatedAtIso: string, now: number): string {
  const elapsed = now - Date.parse(updatedAtIso);
  if (!Number.isFinite(elapsed)) return '';
  if (elapsed < minute) return '今';
  if (elapsed < hour) return `${Math.floor(elapsed / minute)}分`;
  if (elapsed < day) return `${Math.floor(elapsed / hour)}時間`;
  if (elapsed < week) return `${Math.floor(elapsed / day)}日`;
  if (elapsed < month) return `${Math.floor(elapsed / week)}週`;
  if (elapsed < year) return `${Math.floor(elapsed / month)}か月`;
  return `${Math.floor(elapsed / year)}年`;
}
