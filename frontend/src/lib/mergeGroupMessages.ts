import type { GroupMessage } from "./groupchat";

export function mergeGroupMessages(current: GroupMessage[], incoming: GroupMessage[]) {
  const byKey = new Map<string, GroupMessage>();
  const keysById = new Map<string, string>();

  for (const message of [...current, ...incoming]) {
    const scope = message.tempId
      ? JSON.stringify([message.senderType, message.userId ?? null, message.tempId])
      : undefined;
    const scopedKey = scope ? `temp:${scope}` : undefined;
    const key = keysById.get(message.id) ?? scopedKey ?? `id:${message.id}`;
    const existing = byKey.get(key);
    if (existing && !existing.pending && message.pending) continue;

    if (existing && existing.id !== message.id) keysById.delete(existing.id);
    byKey.set(key, message);
    keysById.set(message.id, key);
  }

  return [...byKey.values()].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)
  );
}
