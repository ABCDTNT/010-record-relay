# 010-record-relay

Local relay that makes the in-game **record (動画)** feature work on Beatmania IIDX 34 servers that don't support it. Videos are saved to disk, never uploaded.

This project was produced with **DeepSeek V4.1 Flash 1017** doing the bulk of the work; the author only supplied direction and corrections.

No game files are included — bring your own.

The relay sits between the game and your real server: authentication, scores and song selection are proxied untouched, while everything recording-related is handled locally.

> Unofficial. Based on observation of the client protocol; can break on game updates.

## How it works

| Step | Behaviour |
|---|---|
| `services.get` | Rewrites the advertised server URLs back to the relay, so the client stays in the loop |
| `facility.get` | Forces `country="JP"` so the JP-only feature is unlocked |
| `pc.common` | Injects `movie_upload` pointing at the relay, replacing whatever the server sent |
| `/movie/*`, `/movie-upload/*` | Served locally; the video body is written to `Videos\` |

## Requirements

1. LDJ-010 `bm2dx.dll`. The *Disable Server Region Check* patch is **not required** but recommended; patch instructions will be uploaded (TODO). Untested and not guaranteed on IIDX 33 and older.
2. NVIDIA GPU with NVENC. AMD with `nvencoder-amf` should work in theory but is untested; reports welcome — see [nvencoder-amf](https://github.com/OffbeatDX/nvencoder-amf).

## Setup

1. Extract anywhere; avoid paths with spaces
2. Edit `config.json`, replace `SERVER_HOST` in `upstream` with your server (`host:port`)
3. Run `START.CMD`
4. Wait for `READY - you can start the game now.`
5. In spice2x set the server address to `http://127.0.0.1:4399`
6. Start the game, play a song, save the video from the result screen

Videos land in `Videos\` next to `START.CMD`.

## Config

| Key | Default | Meaning |
|---|---|---|
| `upstream` | `SERVER_HOST` | Server to proxy to, `host:port` |
| `listen_ports` | `[573, 4399]` | Local ports; `4399` is the one to use |
| `force_local_services` | `true` | Keep the client pointed at the relay |
| `force_region_jp` | `true` | Force JP region |
| `local_only_movie` | `true` | Never send recording traffic upstream |
| `video_dir` | `Videos` | Output folder, relative to `START.CMD` |
| `keep_upstream_raw` | `true` | Dump upstream responses to `upstream-raw\` |
| `record_api` | `""` | Optional external receiver (`host:port`); empty means the relay saves by itself |

## Limitations

- Not a server: the upstream must be reachable, and login/scores go through it
- Videos are local only; no in-game video list or playback
- Filenames carry timestamp, song ID and hash prefix — no player name
- Only recording is covered; event/content data still comes from the upstream
- NVIDIA path tested only; AMD untested
- Only one build and one machine tested

## Troubleshooting

- **No 動画 button**: `bm2dx.dll` patch missing, or the relay isn't running
- **Login fails**: spice2x address must be `http://127.0.0.1:4399`, and `upstream` must be a real host
- **Save hangs or 500**: check `relay.log`; `SAVE-FAIL` means the write was blocked (add the folder to your AV whitelist)
- **Port in use**: another instance is running; `START.CMD` kills it on start, otherwise reboot
- **Client ignores the relay**: `relay.log` should show `SERVICES-LOCAL`; if not, the upstream changed its response shape

## Tested with

- NVIDIA GPU
- LDJ-010 `0916`
- maomani / Asphyxia

## Credits

- [spice2x](https://github.com/spice2x)
- [010-record-api](https://github.com/bookqaq/010-record-api) — the original upload handler this project takes its design from
- Node.js (unmodified `node.exe` bundled for portability)

## License

Copyright (C) 2026 ABCDTNT — GNU General Public License v3.0 or later, see [LICENSE](LICENSE).

The bundled `runtime/node.exe` is an unmodified Node.js binary and remains under its own license.

## TODO

- Upload patching instructions for `bm2dx.dll`
