import { defineConfig } from "@playwright/test";

const RELAY = "http://localhost:3100";
const APP = "http://localhost:8099";

export default defineConfig({
  testDir: "./e2e",
  timeout: 45_000,
  workers: 2,
  fullyParallel: true,
  use: {
    baseURL: APP,
    permissions: ["microphone"],
    launchOptions: {
      args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
    },
  },
  webServer: [
    { command: "node server/index.js", url: `${RELAY}/health`, env: { PORT: "3100" } },
    {
      // Builds the real web app against the test relay, then serves it.
      command: "npx expo export -p web --clear --output-dir e2e/.dist && npx expo serve e2e/.dist --port 8099",
      url: APP,
      env: { EXPO_PUBLIC_SERVER_URL: RELAY },
      timeout: 180_000,
    },
  ],
});
