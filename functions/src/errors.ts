export class DomainError extends Error {
  constructor(
    public readonly code: "invalid-argument" | "unauthenticated" | "permission-denied" | "not-found" | "failed-precondition" | "conflict" | "internal",
    message: string,
  ) {
    super(message);
    this.name = "DomainError";
  }
}

export function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) throw new DomainError("failed-precondition", message);
}

export function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new DomainError("invalid-argument", `${field} must be a non-empty string.`);
  }
  return value.trim();
}

export function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new DomainError("invalid-argument", "Request body must be an object.");
  }
  return value as Record<string, unknown>;
}
