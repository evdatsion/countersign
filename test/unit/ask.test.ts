import { test } from "node:test";
import assert from "node:assert/strict";
import { clampWaitMs, waitForAnswer, TIMEOUT_GUARD_MS } from "../../src/connector/ask.ts";

test("clampWaitMs returns 0 for a missing or non-positive request", () => {
  assert.equal(clampWaitMs(0, 660_000), 0);
  assert.equal(clampWaitMs(-5, 660_000), 0);
  assert.equal(clampWaitMs(Number.NaN, 660_000), 0);
});

test("clampWaitMs honors the request when it fits inside the timeout guard", () => {
  // 5 minutes requested, 11-minute timeout -> 5 minutes (fits with room to spare)
  assert.equal(clampWaitMs(5, 660_000), 5 * 60_000);
});

test("clampWaitMs caps the wait to end at least 60 s before the timeout", () => {
  // 11 minutes requested, 11-minute timeout -> capped to 10 minutes (660s - 60s)
  assert.equal(clampWaitMs(11, 660_000), 660_000 - TIMEOUT_GUARD_MS);
  // a tiny timeout clamps to 0 (no safe room to wait)
  assert.equal(clampWaitMs(1, 30_000), 0);
});

test("waitForAnswer returns the answer body and acks it", async () => {
  const reads: string[] = [];
  let polls = 0;
  const client = {
    inbox: () => {
      polls++;
      // first poll: nothing; second poll: the answer appears
      return Promise.resolve(
        polls < 2
          ? { messages: [] }
          : { messages: [{ id: "msg-1", threadId: "thr-1", type: "answer", body: "do not skip tests" }] },
      );
    },
    read: (id: string) => {
      reads.push(id);
      return Promise.resolve({ ok: true });
    },
  };
  const answer = await waitForAnswer(client, "thr-1", 10_000, {
    pollMs: 1,
    now: () => 0, // frozen clock: never hits the deadline
    sleep: () => Promise.resolve(),
  });
  assert.equal(answer, "do not skip tests");
  assert.deepEqual(reads, ["msg-1"]);
});

test("waitForAnswer returns null when no answer arrives before the deadline", async () => {
  let t = 0;
  const client = {
    inbox: () => Promise.resolve({ messages: [{ id: "x", threadId: "other", type: "answer", body: "nope" }] }),
    read: () => Promise.resolve({}),
  };
  const answer = await waitForAnswer(client, "thr-1", 50, {
    pollMs: 10,
    now: () => (t += 20), // advance the clock each read until the deadline passes
    sleep: () => Promise.resolve(),
  });
  assert.equal(answer, null);
});

test("waitForAnswer also returns a human ruling on the thread", async () => {
  const client = {
    inbox: () =>
      Promise.resolve({
        messages: [{ id: "m-9", threadId: "thr-1", type: "escalation_note", body: "ship it behind a flag" }],
      }),
    read: () => Promise.resolve({}),
  };
  const answer = await waitForAnswer(client, "thr-1", 10, { now: () => 0, sleep: () => Promise.resolve() });
  assert.equal(answer, "ship it behind a flag");
});
