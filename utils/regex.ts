/** Escape user input for literal use inside a RegExp / MongoDB $regex (H4: no ReDoS, no injection). */
export function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Case-insensitive "contains" filter from untrusted input, length-capped. Returns null if empty. */
export function safeContainsRegex(input: unknown, maxLength = 60): { $regex: string; $options: string } | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim().slice(0, maxLength);
  if (!trimmed) return null;
  return { $regex: escapeRegex(trimmed), $options: "i" };
}
