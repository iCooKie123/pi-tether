// Replay-without-owner spec: the question is fired while NO owner is
// connected (scenario run straight against the mock control API), then the
// owner page opens and session_sync must re-announce the pending
// extension_ui_request. Answering it resolves the flow on the mock. The
// expired-TTL twin asserts a flow past its expiry is never re-announced
// (mock `ttl_ms` mirrors the extension's FLOW_TTL_MS drop).
import { expect, test } from "@playwright/test";
import { bootChat, clickSemantics, semanticsText } from "./helpers.ts";
import { getMockState, resetMock, runScenario } from "./seed.ts";

test("question fired with no owner connected is re-announced on owner connect and answering resolves it", async ({ page }) => {
  await resetMock();
  // Fire the ask BEFORE the owner exists: the mock's sendInner is a no-op
  // (no appPeer), so only the pending uiRequests record survives — exactly
  // the extension's zero-peer registration case.
  await runScenario("ask_user_select");
  expect((await getMockState()).appPeer).toBeNull();

  await bootChat(page);

  await expect
    .poll(async () => (await semanticsText(page)).includes("Pick one"), { timeout: 10_000 })
    .toBeTruthy();

  await clickSemantics(page, "alpha");
  await page.waitForTimeout(400); // Submit enables on radio setState
  await clickSemantics(page, "Submit");

  await expect
    .poll(async () => {
      const s = await getMockState();
      return (
        s.uiRequests.length > 0 &&
        s.uiRequests.every((r) => r["answered"] === true) &&
        s.uiResponses.some((r) => r["value"] === "alpha")
      );
    }, { timeout: 5_000 })
    .toBeTruthy();
  // The resumed continuation stream lands (replyTo was null pre-connect, so
  // only the answered/response assertions above gate the fix).
});

test("expired ask flow is NOT re-announced when the owner connects", async ({ page }) => {
  await resetMock();
  // ttl_ms: 0 → the flow is already expired by the time the owner syncs.
  await runScenario("ask_user_select", { ttl_ms: 0 });
  expect((await getMockState()).appPeer).toBeNull();

  await bootChat(page);
  // Give every reconnect double-sync a beat to (wrongly) re-emit.
  await page.waitForTimeout(3000);

  expect(await semanticsText(page)).not.toContain("Pick one");
  const s = await getMockState();
  expect(s.uiRequests).toHaveLength(1);
  expect(s.uiRequests[0]?.["answered"]).toBe(false); // dropped, never answered
});
