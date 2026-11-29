import assert from "node:assert/strict";
import * as Fs from "node:fs";
import test from "node:test";

import { checkPlan, createReadOnlyFetch, PLANS } from "../scripts/live-smoke.mjs";

test("the live smoke covers exactly each plugin's manifest read tools", () => {
  for (const [pluginId, plan] of Object.entries(PLANS)) {
    const manifest = JSON.parse(
      Fs.readFileSync(
        new URL(`../plugins/${pluginId}/.tritonai-plugin/plugin.json`, import.meta.url),
      ),
    );
    assert.deepEqual(checkPlan(manifest, plan), [], pluginId);
  }
});

test("the live smoke permits read-only schedule queries and refuses mutations", async () => {
  const log = { failures: [], refused: [] };
  const sent = [];
  const guarded = createReadOnlyFetch(async (input, init) => {
    sent.push(init?.method ?? "GET");
    return new Response("{}");
  }, log);
  await guarded("https://graph.microsoft.com/v1.0/me/messages");
  await guarded("https://oauth2.googleapis.com/token", { method: "POST" });
  await guarded("https://graph.microsoft.com/v1.0/me/calendar/getSchedule", { method: "POST" });
  for (const [url, method] of [
    ["https://graph.microsoft.com/v1.0/me/messages/x/move", "POST"],
    ["https://www.googleapis.com/drive/v3/files/x", "PATCH"],
    ["https://www.googleapis.com/drive/v3/files/x", "DELETE"],
    ["https://oauth2.googleapis.com/revoke", "POST"],
  ]) {
    await assert.rejects(guarded(url, { method }), TypeError);
  }
  await assert.rejects(
    guarded(new Request("https://gmail.googleapis.com/x", { method: "PUT" })),
    TypeError,
  );
  assert.deepEqual(sent, ["GET", "POST", "POST"]);
  assert.equal(log.refused.length, 5);
});

test("the live smoke hands large provider errors back intact", { timeout: 5_000 }, async () => {
  const log = { failures: [], refused: [] };
  const body = JSON.stringify({ error: { code: "TooLarge", detail: "x".repeat(64 * 1024) } });
  // Several chunks, so the guard stops reading before the stream ends.
  const chunks = body.match(/[^]{1,8192}/gu).map((chunk) => new TextEncoder().encode(chunk));
  const guarded = createReadOnlyFetch(async () => {
    const stream = new ReadableStream({
      pull(controller) {
        const next = chunks.shift();
        if (next) controller.enqueue(next);
        else controller.close();
      },
    });
    return new Response(stream, { status: 400 });
  }, log);
  const response = await guarded("https://graph.microsoft.com/v1.0/me/messages");
  assert.equal((await response.text()).length, body.length);
  assert.deepEqual(log.failures, [{ host: "graph.microsoft.com", status: 400, code: null }]);
});
