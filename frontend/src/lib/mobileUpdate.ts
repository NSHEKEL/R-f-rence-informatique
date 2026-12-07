export function isNewerVersion(candidate: string, current: string): boolean {
  const parse = (value: string) => value.trim().replace(/^v/i, "").split("-")[0].split(".").map((part) => Number(part.replace(/\D/g, "")) || 0);
  const left = parse(candidate), right = parse(current);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    if ((left[index] ?? 0) !== (right[index] ?? 0)) return (left[index] ?? 0) > (right[index] ?? 0);
  }
  return false;
}
