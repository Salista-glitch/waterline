import assert from "node:assert/strict";
import { test } from "node:test";
import { attemptOutcome, readAlert } from "../src/rules.js";

const alert = { eventId: "9961D28E-5F11-4395-A4DC-86EAC0F23ECD", zone: "westbank", kind: "outage", mode: "fail-once" };

test("event IDs are normalized and option values must come from the demo catalogue", () => {
  assert.deepEqual(readAlert(alert), { ...alert, eventId: alert.eventId.toLowerCase() });
  for (const bad of [
    null, { ...alert, eventId: "missing" }, { ...alert, zone: "unknown" },
    { ...alert, kind: "constructor" }, { ...alert, mode: ["fail-once"] },
  ]) {
    assert.equal(readAlert(bad), null);
  }
});

test("the failed first attempt schedules a four second retry that can succeed", () => {
  assert.deepEqual(attemptOutcome("fail-once", 1), { status: "retry", action: "retry_scheduled", delay: 4 });
  assert.deepEqual(attemptOutcome("fail-once", 2), { status: "delivered", action: "delivered", delay: 0 });
});

test("persistent failures wait longer before the final attempt and then stop", () => {
  assert.equal(attemptOutcome("always-fail", 2).delay, 8);
  assert.deepEqual(attemptOutcome("always-fail", 3), { status: "failed", action: "failed", delay: 0 });
  assert.equal(attemptOutcome("success", 1).status, "delivered");
});
