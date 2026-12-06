export type MobilePreset = "today" | "yesterday" | "week" | "month" | "year" | "custom";
export function mobileDate(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}
export function mobilePeriod(preset: Exclude<MobilePreset, "custom">, now = new Date()) {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const start = new Date(end);
  if (preset === "yesterday") { start.setUTCDate(start.getUTCDate() - 1); end.setUTCDate(end.getUTCDate() - 1); }
  if (preset === "week") start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
  if (preset === "month") start.setUTCDate(1);
  if (preset === "year") start.setUTCFullYear(start.getUTCFullYear(), 0, 1);
  return { date_from: mobileDate(start), date_to: mobileDate(end) };
}
