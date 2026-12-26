export const ROLE_TONE_COUNT = 6;

type Roster = readonly { id: string }[];
const palettes = new WeakMap<Roster, Map<string, number>>();

function preferredTone(seed: string): number {
  if (!seed) return 0;
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % ROLE_TONE_COUNT;
}

// Resolve collisions once per roster. Existing preferred hues get first
// choice, then ties use the least occupied hue in stable ID order.
export function roleToneIndex(roleId: string, roles?: Roster): number {
  if (!roles?.length) return preferredTone(roleId);
  let assigned = palettes.get(roles);
  if (!assigned) {
    assigned = new Map();
    const counts = Array<number>(ROLE_TONE_COUNT).fill(0);
    const collisions: string[] = [];
    for (const id of [...new Set(roles.map(r => r.id))].sort()) {
      const tone = preferredTone(id);
      if (counts[tone]) collisions.push(id);
      else {
        assigned.set(id, tone);
        counts[tone]++;
      }
    }
    for (const id of collisions) {
      const least = Math.min(...counts);
      let tone = preferredTone(id);
      while (counts[tone] > least) tone = (tone + 1) % ROLE_TONE_COUNT;
      assigned.set(id, tone);
      counts[tone]++;
    }
    palettes.set(roles, assigned);
  }
  return assigned.get(roleId) ?? preferredTone(roleId);
}

export function roleToneClass(roleId: string, roles: Roster): string {
  return "role-tone-" + roleToneIndex(roleId, roles);
}

export function avatarInitial(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "A";
  const first = Array.from(trimmed)[0] ?? "A";
  return /^[a-z]$/.test(first) ? first.toUpperCase() : first;
}
