type NamedRole = { id: string; name: string };

// Keep the exact label and token boundaries shared between composition and
// title generation. A raw @name in the body is not a selected member.
export function labelFor(role: NamedRole, roles: readonly NamedRole[]): string {
  const same = roles.filter(item => item.name === role.name);
  if (same.length === 1) return role.name;
  for (let length = 4; length <= role.id.length; length += 1) {
    const prefix = role.id.slice(0, length);
    if (same.filter(item => item.id.startsWith(prefix)).length === 1) return role.name + "#" + prefix;
  }
  return role.name + "#" + role.id;
}

export function mentionPattern(label: string) {
  const escaped = label.replace(/[.*+?^${}()|[\]{}\\]/g, "\\$&");
  return new RegExp("(^|\\s)@" + escaped + "(?=\\s|$|[，。；！？、：,.!?;:])", "g");
}
