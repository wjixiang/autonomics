/** Map 0–100% from green through amber to red. */
export function composerIndicatorColor(percentage: number): string {
  const bounded = Math.min(100, Math.max(0, percentage));
  const hue = 145 - 1.2 * bounded;
  return `oklch(65% 0.15 ${hue})`;
}
