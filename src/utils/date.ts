export function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10).replaceAll('-', '/')
}

export function formatMonthDay(date: Date): string {
  return formatDate(date).slice(5)
}

export function getYear(date: Date): string {
  return formatDate(date).slice(0, 4)
}
