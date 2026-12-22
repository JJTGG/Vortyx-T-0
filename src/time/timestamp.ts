// Require an explicit timezone and a real calendar date; Date.parse alone
// accepts ambiguous input and normalizes impossible dates.
export function parseTimestamp(value: unknown): number {
  if (typeof value !== "string") return NaN
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(value)
  if (!match) return NaN
  const [, y, m, d, h, min, s, zone] = match
  const year = Number(y), month = Number(m), day = Number(d)
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1] ||
      Number(h) > 23 || Number(min) > 59 || Number(s) > 59) return NaN
  if (zone !== "Z" && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4)) > 59)) return NaN
  const time = Date.parse(value)
  // Keep arithmetic inside the supported four-digit year range.
  return Number.isFinite(time) && time >= -62167219200000 && time <= 253402300799999 ? time : NaN
}
