import { test, expect } from "@playwright/test";

const databaseName = "browser-transport-identity-experiment";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("binding-status")).toHaveText("Verified");
});

test("creates separate identities and verifies the first revision-one binding", async ({ page }) => {
  await expect(page.getByTestId("mycelium-fingerprint")).toHaveText(/^[0-9a-f]{2}(:[0-9a-f]{2}){7}$/);
  await expect(page.getByTestId("peer-id")).not.toBeEmpty();
  await expect(page.getByTestId("binding-revision")).toHaveText("1");
  await expect(page.getByTestId("fixture-address")).toContainText("/ip4/127.0.0.1/tcp/4001/p2p/");
  await expect(page.getByText(/synthetic.*non-dialable/i)).toBeVisible();
});

test("reload preserves both identities and the derived Peer ID", async ({ page }) => {
  const fingerprint = await page.getByTestId("mycelium-fingerprint").textContent();
  const peerId = await page.getByTestId("peer-id").textContent();

  await page.reload();

  await expect(page.getByTestId("binding-status")).toHaveText("Verified");
  await expect(page.getByTestId("mycelium-fingerprint")).toHaveText(fingerprint);
  await expect(page.getByTestId("peer-id")).toHaveText(peerId);
  await expect(page.getByTestId("binding-revision")).toHaveText("1");
});

test("rotating transport changes Peer ID but preserves the P-256 fingerprint and advances revision", async ({ page }) => {
  const fingerprint = await page.getByTestId("mycelium-fingerprint").textContent();
  const peerId = await page.getByTestId("peer-id").textContent();

  await page.getByTestId("rotate-transport").click();

  await expect(page.getByTestId("binding-status")).toHaveText("Verified");
  await expect(page.getByTestId("mycelium-fingerprint")).toHaveText(fingerprint);
  await expect(page.getByTestId("peer-id")).not.toHaveText(peerId);
  await expect(page.getByTestId("binding-revision")).toHaveText("2");
});

test("clearing the experiment database creates a new test identity", async ({ page }) => {
  const fingerprint = await page.getByTestId("mycelium-fingerprint").textContent();

  await page.evaluate((name) => new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = resolve;
    request.onerror = () => reject(request.error ?? new Error("Could not clear experiment database"));
    request.onblocked = () => reject(new Error("Experiment database was unexpectedly blocked"));
  }), databaseName);
  await page.reload();

  await expect(page.getByTestId("binding-status")).toHaveText("Verified");
  await expect(page.getByTestId("mycelium-fingerprint")).not.toHaveText(fingerprint);
  await expect(page.getByTestId("binding-revision")).toHaveText("1");
});
