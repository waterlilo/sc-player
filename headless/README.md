# Headless sc player

Runs `sc player`'s SoundCloud client, waveform-checked DRM/preview substitution, personal library index and two-way vault sync as a lightweight Node 24 HTTP daemon — with no Electron binary, Chromium window or X11/Wayland session.

Designed for home servers, NAS boxes, smart-speaker backends and media scripts that need clean JSON endpoints for searching, streaming, liking and syncing a user's library.

## Quick start (Docker)

From the `headless/` directory:

```bash
cp .env.example .env      # optional: proxy, SC_API sync server, API token
docker compose up -d --build
curl http://127.0.0.1:8792/health
```

## Quick start (Node 24)

From the repository root:

```bash
npm ci
npm run build:headless
SCPLAYER_DATA_DIR=./headless/data-dev npm run start:headless
```

By default the daemon listens on `127.0.0.1:8792` (`0.0.0.0:8792` inside the container, bound to `127.0.0.1:8792` on the host in `docker-compose.yml`). Set `SCPLAYER_API_TOKEN` whenever the port is reachable beyond `localhost`; every request must then carry `Authorization: Bearer <token>`.

## Signing in

Sign in to an `sc player` account (two-way sync of likes, own playlists, followed artists and own lyrics when `SC_API` or `server.local.json` is configured):

```bash
curl -X POST http://127.0.0.1:8792/account/signin \
  -H "Content-Type: application/json" \
  -d '{"login":"your_login","password":"your_password"}'
```

Or attach a SoundCloud `oauth_token` session directly (optional; public search, playback, waveform substitution and `sc player` vault sync all work without a SoundCloud sign-in):

```bash
curl -X POST http://127.0.0.1:8792/auth/token \
  -H "Content-Type: application/json" \
  -d '{"token":"2-xxxxxx-..."}'
```

## HTTP API

All responses are UTF-8 JSON.

| Request | Purpose |
|---|---|
| `GET /health` | Daemon version, SoundCloud auth state, library counts and vault sync status |
| `GET /wave?mode=wave\|likes` | Personal mix combining recent likes, deeper likes and related tracks (`wave`), or shuffled likes (`likes`) |
| `GET /search?q=<text>&kind=track\|artist\|playlist\|album` | Voice- and typo-tolerant search across own playlists, cached personal likes and SoundCloud (`raw`, `artist`, `title` and JSON `alts` hints optional) |
| `GET /stream?id=<trackId>` | Stream URL (`hls` or `progressive`). Protected (`drm`) and 30 s `Go+` preview tracks automatically substitute a public full upload checked by waveform or strict metadata/duration match |
| `GET /related?id=<trackId>` | Playable related tracks for track/artist radio |
| `GET /tracks?ids=1,2,3` | Batch track metadata lookup |
| `GET /lyrics?id=<trackId>` | Synced or plain lyrics from Better Lyrics, Unison, LRCLIB or the user's own synced lyrics |
| `GET /playlists` | Own local playlists, saved playlists and SoundCloud playlists |
| `GET /library-artists` | Top artists from the user's likes/follows and playlist titles (useful as speech-recognition hints) |
| `POST /rate` `{ "id": 123, "like": true }` | Like or unlike a track locally and queue vault sync |
| `POST /sync` | Trigger an immediate two-way vault sync |
| `POST /account/signin`, `POST /account/signout` | Sign in to or out of an `sc player` sync account |
| `POST /auth/token` `{ "token": "…" }` | Set or clear the SoundCloud session token |
