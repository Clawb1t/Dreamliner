/** Custom-ID prefix for every Quarantine component. */
export const QUARANTINE_PREFIX = "dl:quar:";

export const QUARANTINE_ACTIONS = ["release", "timeout", "kick", "softban", "ban", "assign", "message", "note", "extend"] as const;
export type QuarantineAction = (typeof QUARANTINE_ACTIONS)[number];

/** Review post buttons. */
export function quarantineButtonId(action: QuarantineAction, id: number): string {
  return `${QUARANTINE_PREFIX}${action}:${id}`;
}

/** The form each button opens. */
export function quarantineModalId(action: Exclude<QuarantineAction, "assign">, id: number): string {
  return `${QUARANTINE_PREFIX}modal:${action}:${id}`;
}

/** The form behind the "Quarantine" member menu item. */
export function quarantineNewModalId(userId: string): string {
  return `${QUARANTINE_PREFIX}new:${userId}`;
}

export const FIELD_TEXT = "text";
export const FIELD_DURATION = "duration";
export const FIELD_DELETE = "delete";

export type ParsedQuarantineId =
  | { kind: "button"; action: QuarantineAction; id: number }
  | { kind: "modal"; action: QuarantineAction; id: number }
  | { kind: "new"; userId: string };

export function parseQuarantineId(customId: string): ParsedQuarantineId | null {
  if (!customId.startsWith(QUARANTINE_PREFIX)) return null;
  const parts = customId.slice(QUARANTINE_PREFIX.length).split(":");
  if (parts.length === 2 && parts[0] === "new" && /^\d{15,20}$/.test(parts[1]!)) return { kind: "new", userId: parts[1]! };
  const kind = parts[0] === "modal" ? "modal" : "button";
  if (kind === "modal") parts.shift();
  const [action, id] = parts;
  if (parts.length !== 2 || !/^\d{1,12}$/.test(id!) || !(QUARANTINE_ACTIONS as readonly string[]).includes(action!)) return null;
  return { kind, action: action as QuarantineAction, id: Number(id) };
}
