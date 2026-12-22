import { test } from "node:test";
import assert from "node:assert/strict";
import { EscalationWatcher, notificationText, toastCommand } from "../../src/connector/notify.ts";

test("the notification states a count and nothing an agent wrote", () => {
  assert.equal(notificationText(1), "1 thread needs you. Open the dashboard to see it.");
  assert.equal(notificationText(3), "3 threads need you. Open the dashboard to see them.");
});

test("each platform gets a fixed command with the text as a separate argument", () => {
  const text = notificationText(2);
  assert.deepEqual(toastCommand("linux", text), { file: "notify-send", args: ["Countersign", text] });
  const mac = toastCommand("darwin", text)!;
  assert.equal(mac.file, "osascript");
  assert.equal(mac.args.at(-1), text);
  assert.equal(toastCommand("win32", text)!.file, "msg");
  assert.equal(toastCommand("aix", text), undefined);
});

test("the watcher announces each open escalation once", async () => {
  let open = [{ id: "esc-1" }];
  const shown: string[] = [];
  const watcher = new EscalationWatcher(
    { listEscalations: () => Promise.resolve({ escalations: open }) },
    (t) => shown.push(t),
  );
  assert.equal(await watcher.check(), 1);
  assert.equal(await watcher.check(), 0);
  open = [{ id: "esc-1" }, { id: "esc-2" }];
  assert.equal(await watcher.check(), 1);
  assert.deepEqual(shown, [notificationText(1), notificationText(2)]);
});
