export const ROLE_TONE_COUNT = 6;

export function roleToneIndex(seed: string): number {
  if (!seed) return 0;
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % ROLE_TONE_COUNT;
}

export function avatarInitial(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "A";
  const first = Array.from(trimmed)[0] ?? "A";
  return /^[a-z]$/.test(first) ? first.toUpperCase() : first;
}
