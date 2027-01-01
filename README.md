# ConnectionApp

Peer-to-peer chat, voice calls, and file transfer between two devices. Expo client plus a Socket.IO relay.

## Run the client

```bash
npm install
npx expo start
```

Optional: point at your server with `EXPO_PUBLIC_SERVER_URL` (see `.env.example`).

## Run the relay

```bash
cd server
npm install
node index.js
```

The server listens on port `3000` by default (`PORT` to override). `GET /health` reports process health.

For production, put HTTPS and WSS behind a reverse proxy (nginx/Caddy) and set:

- Client: `EXPO_PUBLIC_SERVER_URL=https://your-domain`
- Server: `CORS_ORIGIN=https://your-domain`

Do not expose the raw IP over plain HTTP for real users. The app currently allows unencrypted traffic (`usesCleartextTraffic` and `NSAllowsArbitraryLoads` in `app.json`) because the default server is `http://`. Remove both once the server has HTTPS.

Browsers only allow the microphone on `https://` or `localhost`, so voice messages and calls on the web version need HTTPS too.

Calls between two different networks may need a TURN server: set `EXPO_PUBLIC_TURN_URL`, `EXPO_PUBLIC_TURN_USERNAME` and `EXPO_PUBLIC_TURN_CREDENTIAL`.

## Run on a phone

Calls use native code, so Expo Go is not enough. Make a development build:

```bash
npx eas-cli build --profile development --platform android
```

## Test

```bash
cd server && npm install && cd ..
npm test                          # relay server
npx playwright install chromium   # once
npm run test:e2e                  # two browsers chatting, sharing files and calling
npm run typecheck && npm run lint
```

## What works in v1

- Shared Socket.IO connection across Dashboard and Connect
- Create / join a 6-character channel
- Chat, typing indicators, images, documents, voice messages
- Voice calls (accept, decline, mute, hang up, reconnect grace period)

Accounts, contacts, screen sharing, E2E encryption, and group calls are later phases.
