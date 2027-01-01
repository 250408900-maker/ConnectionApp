import { expect, test, type Browser, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

async function device(browser: Browser) {
  const page = await (await browser.newContext()).newPage();
  await page.goto("/");
  await expect(page.getByText("SERVER LINKED")).toBeVisible();
  return page;
}

async function openChannel(page: Page) {
  const created = page.getByText(/^Channel created: /);
  await page.getByText("LOG ▼").click();
  await page.getByText("Open a Channel").click();
  const code = (await created.innerText()).slice(-6);
  await page.getByText("HIDE LOG ▲").click();
  return code;
}

async function pair(browser: Browser) {
  const host = await device(browser);
  const guest = await device(browser);
  const code = await openChannel(host);
  await guest.getByPlaceholder("000000").fill(code);
  await guest.getByPlaceholder("000000").press("Enter");
  for (const page of [host, guest]) await expect(page.getByText("PEER ONLINE")).toBeVisible();
  return { host, guest, code };
}

async function attach(page: Page, kind: "Photo" | "File", file: { name: string; mimeType: string; buffer: Buffer }) {
  await page.getByText("📎").click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: kind }).click();
  await (await chooser).setFiles(file);
}

test("chat goes both ways, once each, with a typing hint", async ({ browser }) => {
  const { host, guest } = await pair(browser);
  await host.getByPlaceholder("transmit...").pressSequentially("hello");
  await expect(guest.getByText("Peer is transmitting...")).toBeVisible();
  await host.getByPlaceholder("transmit...").press("Enter");
  await expect(guest.getByText("hello", { exact: true })).toHaveCount(1);
  await expect(host.getByText("✓✓ delivered")).toHaveCount(1);

  await guest.getByPlaceholder("transmit...").fill("hi back");
  await guest.getByText("SEND", { exact: true }).click();
  await expect(host.getByText("hi back", { exact: true })).toHaveCount(1);
});

test("the send button fits on a phone screen", async ({ browser }) => {
  const { host } = await pair(browser);
  await host.setViewportSize({ width: 360, height: 740 });
  await expect(host.getByText("SEND", { exact: true })).toBeInViewport({ ratio: 1 });
});

test("a wrong code explains itself", async ({ browser }) => {
  const page = await device(browser);
  await page.getByPlaceholder("000000").fill("zzzzzz");
  await page.getByText("Join Channel").click();
  await expect(page.getByText("Session not found.")).toBeVisible();
  await page.getByRole("button", { name: "OK" }).click();
  await expect(page.getByText("Session not found.")).toBeHidden();
});

test("a file arrives intact and a photo is shown", async ({ browser }) => {
  const { host, guest } = await pair(browser);
  // Large enough to need several chunks.
  const buffer = Buffer.alloc(200_000, "connection app ");
  await attach(host, "File", { name: "notes.txt", mimeType: "text/plain", buffer });
  await expect(guest.getByText("tap to open")).toBeVisible();
  const download = guest.waitForEvent("download");
  await guest.getByText("notes.txt").click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe("notes.txt");
  expect((await readFile(await saved.path())).equals(buffer)).toBe(true);

  await attach(guest, "Photo", { name: "dot.png", mimeType: "image/png", buffer: Buffer.from(PNG, "base64") });
  await expect(host.locator(`img[src*="${PNG.slice(0, 40)}"]`)).toHaveCount(1);
});

test("a voice message can be recorded, sent and played", async ({ browser }) => {
  const { host, guest } = await pair(browser);
  await host.getByText("🎤").click();
  await expect(host.getByText("RECORDING 00:02")).toBeVisible();
  await host.getByText("■").click();
  await expect(host.getByText("✓✓ delivered")).toBeVisible();
  await guest.getByText("▶").click();
  await expect(guest.getByText("❚❚")).toBeVisible();
  await expect(guest.getByText("Playback failed")).toBeHidden();
});

test("a voice call connects, mutes and ends on both sides", async ({ browser }) => {
  const { host, guest } = await pair(browser);
  await host.getByLabel("Start voice call").click();
  await guest.getByText("Answer").click();
  for (const page of [host, guest]) await expect(page.getByText(/On call 00:0[1-9]/)).toBeVisible();

  // Real audio is flowing, not just signalling.
  await expect
    .poll(() =>
      guest.evaluate(() => {
        const audio = document.getElementById("call-audio") as HTMLAudioElement | null;
        return audio ? audio.currentTime : 0;
      })
    )
    .toBeGreaterThan(0.5);

  await host.getByLabel("Mute", { exact: true }).click();
  await expect(host.getByLabel("Unmute")).toBeVisible();
  await guest.getByText("End", { exact: true }).click();
  for (const page of [host, guest]) await expect(page.getByText(/On call/)).toBeHidden();
});

test("declining or cancelling a call frees both sides", async ({ browser }) => {
  const { host, guest } = await pair(browser);
  await host.getByLabel("Start voice call").click();
  await guest.getByText("Decline", { exact: true }).click();
  await expect(host.getByText("The peer declined the call.")).toBeVisible();
  await host.getByRole("button", { name: "OK" }).click();

  await guest.getByLabel("Start voice call").click();
  await expect(host.getByText("Incoming call")).toBeVisible();
  await guest.getByText("End", { exact: true }).click();
  await expect(host.getByText("Incoming call")).toBeHidden();
  await expect(guest.getByText("Calling…")).toBeHidden();
});

test("a dropped device rejoins its channel and keeps chatting", async ({ browser }) => {
  const host = await (await browser.newContext()).newPage();
  let drop = () => {};
  let blocked = false;
  await host.routeWebSocket(/:3100/, (ws) => {
    if (blocked) return void ws.close();
    ws.connectToServer();
    drop = () => ws.close();
  });
  await host.goto("/");
  await expect(host.getByText("SERVER LINKED")).toBeVisible();
  const code = await openChannel(host);
  const guest = await device(browser);
  await guest.getByPlaceholder("000000").fill(code);
  await guest.getByText("Join Channel").click();
  await expect(host.getByText("PEER ONLINE")).toBeVisible();

  blocked = true;
  drop();
  await expect(host.getByText("PEER OFFLINE")).toBeVisible();
  blocked = false;
  await expect(host.getByText("PEER ONLINE")).toBeVisible({ timeout: 15_000 });
  await expect(guest.getByText("PEER ONLINE")).toBeVisible();
  await host.getByPlaceholder("transmit...").fill("still here");
  await host.getByPlaceholder("transmit...").press("Enter");
  await expect(guest.getByText("still here", { exact: true })).toBeVisible();
});

test("ending a channel asks first, then closes it for both", async ({ browser }) => {
  const { host, guest } = await pair(browser);
  await host.getByText("END CHANNEL").click();
  await host.getByRole("button", { name: "Cancel" }).click();
  await expect(host.getByText("PEER ONLINE")).toBeVisible();
  await host.getByText("END CHANNEL").click();
  await host.getByRole("button", { name: "End channel" }).click();
  for (const page of [host, guest]) await expect(page.getByText("The channel is no longer active.")).toBeVisible();
});

test("the dashboard opens a channel and shows its state", async ({ browser }) => {
  const page = await (await browser.newContext()).newPage();
  await page.goto("/dashboard");
  await expect(page.getByText("SERVER CONNECTED")).toBeVisible();
  await page.getByText("CREATE CHANNEL").click();
  await expect(page.getByText("COPY CODE")).toBeVisible();
  await page.getByRole("tab", { name: /Dashboard/ }).click();
  await expect(page.getByText("Waiting", { exact: true })).toBeVisible();

  // A second channel would close the first, so it has to ask.
  await page.getByText("CREATE CHANNEL").click();
  await expect(page.getByText("Open a new channel?")).toBeVisible();
});
