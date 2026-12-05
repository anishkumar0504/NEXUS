import { createHash } from "node:crypto";

// Scope client-supplied IDs to the sender and room. Legacy rows keep their original IDs.
export function messageId(
  groupId: string,
  senderType: "USER" | "AGENT" | "SYSTEM",
  tempId: string,
  userId?: string
) {
  const scope = JSON.stringify([groupId, senderType, userId ?? null, tempId]);
  return `msg-${createHash("sha256").update(scope).digest("hex")}`;
}
