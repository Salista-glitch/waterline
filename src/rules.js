export const zones = {
  westbank: "Westbank",
  "cedar-ridge": "Cedar Ridge",
  brookfield: "Brookfield",
};
export const kinds = { outage: "Supply interrupted", restored: "Supply restored" };
export const modes = { success: "Deliver normally", "fail-once": "Fail once", "always-fail": "Always fail" };
export const maxAttempts = 3;
export const leaseSeconds = 20;
const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function readAlert(body) {
  if (typeof body?.eventId !== "string" || !uuid.test(body.eventId) ||
      typeof body.zone !== "string" || !Object.hasOwn(zones, body.zone) ||
      typeof body.kind !== "string" || !Object.hasOwn(kinds, body.kind) ||
      typeof body.mode !== "string" || !Object.hasOwn(modes, body.mode)) {
    return null;
  }

  return { eventId: body.eventId.toLowerCase(), zone: body.zone, kind: body.kind, mode: body.mode };
}

export function attemptOutcome(mode, attempt) {
  const fails = mode === "always-fail" || (mode === "fail-once" && attempt === 1);
  if (!fails) {
    return { status: "delivered", action: "delivered", delay: 0 };
  }
  if (attempt >= maxAttempts) {
    return { status: "failed", action: "failed", delay: 0 };
  }
  return { status: "retry", action: "retry_scheduled", delay: 4 * attempt };
}
