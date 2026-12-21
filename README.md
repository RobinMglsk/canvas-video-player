# Canvas Player
Web video player with no `<video>` element. MP4Box.js demuxes, WebCodecs (`VideoDecoder`/`AudioDecoder`) decodes,
frames are drawn with `drawImage` on a `<canvas>`, audio plays through Web Audio and is the master clock.

Run: `node server.js 8080 /path/to/videos` -> http://localhost:8080/ (open a file, enter a URL, or `?src=/media/x.mp4`).
Needs https or localhost (WebCodecs), and CORS + Range support for remote URLs (falls back to a full download without Range).
Supports non-fragmented MP4/MOV, H.264/HEVC/VP9/AV1 + AAC/Opus (whatever the browser can decode).
Keys: space/k play, arrows seek 5s / volume, j/l 10s, m mute, f fullscreen, 0 restart.
Fragmented MP4 sometimes works (mp4box parses it sequentially) but is not a supported path. Not supported yet: WebM/MKV, rotation metadata, edit lists, playback speed, subtitles.

## Jellyfin
"Jellyfin" on the start screen: sign in (server URL + user), browse Continue watching / libraries / folders, tap to play.
Direct-plays the original file via `/Videos/{id}/stream?static=true` (Range), resumes from the saved position (>5s),
reports Playing/Progress(10s)/Stopped so Jellyfin's watched state updates. Login token is kept in localStorage.
Non-MP4/MOV items (MKV...) show a message; transcoded/HLS streams are not supported yet.
Files: jellyfin.js (client + browse UI). Tests: `mock-jellyfin.mjs` (fake server) + `test-jellyfin.mjs` (playwright).

## Docker
```sh
docker compose up -d --build                 # http://localhost:8080  (plain http: fine on localhost)
MEDIA_DIR=/path/to/videos docker compose up -d   # local files at /?src=/media/<name>.mp4
SITE_ADDRESS=player.example.com docker compose --profile https up -d   # https via Caddy (needed off-localhost)
```
nginx serves the static player and (optionally) /media with Range support. Jellyfin needs no media mount.
Untested here: the sandbox has no Docker, so these files were written but never built.

## Playback errors
Unsupported codec, a dropped connection and an expired Jellyfin session each show a full-screen message with **Try again** (or **Sign in again**) and **Back**; the player is torn down so nothing keeps spinning. Retry resumes at the last position. Buffering that makes no progress for 30 s counts as a lost connection. Test: `node test-errors.mjs` (needs `server.js`, `mock-jellyfin.mjs` and a >5 MB `test.mp4` plus an HEVC `weird.mp4`).
