<p align="center"><img src="public/icon.svg" width="96" height="96" alt=""></p>

# Ubiquitous Garbanzo

[![Latest release](https://img.shields.io/github/v/release/marcusmaavoco/ubiquitous-garbanzo)](https://github.com/marcusmaavoco/ubiquitous-garbanzo/releases/latest)
[![Docker image](https://github.com/marcusmaavoco/ubiquitous-garbanzo/actions/workflows/docker.yml/badge.svg)](https://github.com/marcusmaavoco/ubiquitous-garbanzo/pkgs/container/ubiquitous-garbanzo)
[![Windows app](https://github.com/marcusmaavoco/ubiquitous-garbanzo/actions/workflows/windows.yml/badge.svg)](https://github.com/marcusmaavoco/ubiquitous-garbanzo/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

*Garbanzo* for short.

Sort a folder of images and videos into subfolders by swiping. Drag a card toward a folder, use the on-screen pad, or press a key. The file is moved on disk straight away, and every move can be undone.

There are three ways to run it:

| | What you get | Needs |
| --- | --- | --- |
| [**Docker**](#docker) | A web server; open it in any browser, including your phone's | Docker |
| [**Windows app**](#windows-app) | One portable `.exe` that opens a window; no server, no browser. [Download](https://github.com/marcusmaavoco/ubiquitous-garbanzo/releases/latest) | Windows 10 or 11 |
| [**From source**](#from-source) | The web server, run with Node | Node 18+ |

## Docker

The image is published to GitHub Packages as [`ghcr.io/marcusmaavoco/ubiquitous-garbanzo`](https://github.com/marcusmaavoco/ubiquitous-garbanzo/pkgs/container/ubiquitous-garbanzo). You don't need to clone the repository.

1. Download [`compose.yml`](compose.yml) and [`.env.example`](.env.example) (saved as `.env`) into an empty folder:

   ```bash
   mkdir garbanzo && cd garbanzo
   curl -fsSLO https://raw.githubusercontent.com/marcusmaavoco/ubiquitous-garbanzo/main/compose.yml
   curl -fsSL -o .env https://raw.githubusercontent.com/marcusmaavoco/ubiquitous-garbanzo/main/.env.example
   ```

2. In `.env`, set `MEDIA_PATH` to the folder you want to sort. Set `PUID`/`PGID` to the user that owns that folder (`id -u`, `id -g`).
3. Start it:

   ```bash
   docker compose up -d
   ```

Then open http://localhost:3000. To use it from your phone, set `GARBANZO_BIND=0.0.0.0` in `.env`, run `docker compose up -d` again, and open this computer's address on port 3000, e.g. `http://192.168.1.20:3000` (`ip addr` or `ipconfig` shows yours). The app has no login, so only do this on a network you trust.

Without Compose, the equivalent is:

```bash
docker run -d --name garbanzo --restart unless-stopped \
  -p 127.0.0.1:3000:3000 \
  -v /path/to/your/photos:/media \
  --user "$(id -u):$(id -g)" \
  ghcr.io/marcusmaavoco/ubiquitous-garbanzo:latest
```

| `.env` setting | Default | Meaning |
| --- | --- | --- |
| `MEDIA_PATH` | `./media` | Folder to sort, on the host |
| `GARBANZO_PORT` | `3000` | Port on the host |
| `GARBANZO_BIND` | `127.0.0.1` | `0.0.0.0` lets other devices connect |
| `PUID` / `PGID` | `1000` | User and group that own `MEDIA_PATH` |
| `GARBANZO_IMAGE` / `GARBANZO_TAG` | GHCR image, `latest` | Pin a version with e.g. `GARBANZO_TAG=1.0` |

Images are built for `amd64` and `arm64` (Raspberry Pi, ARM NAS). The container runs as a non-root user on a read-only filesystem and only writes inside the media folder. To update, run `docker compose pull && docker compose up -d`. To use an image built from a clone instead, run `docker build -t ghcr.io/marcusmaavoco/ubiquitous-garbanzo:latest .` and then `docker compose up -d`.

## Windows app

Download the `-portable.exe` file from the [latest release](https://github.com/marcusmaavoco/ubiquitous-garbanzo/releases/latest) and run it. There's nothing to install. On first launch it asks which folder to sort and remembers the choice. Switch folders with **File → Open Folder** (Ctrl+O).

It's the same app as the web version, in its own window. It doesn't start a web server or open a network port, and nothing can connect to it from other devices.

- The `.exe` is not code-signed, so Windows SmartScreen may warn on first run. Choose **More info → Run anyway**.
- Being portable, it unpacks itself to a temporary folder at each launch, so startup takes a few seconds.
- Settings (the remembered folder, window size) are kept in `%APPDATA%\Ubiquitous Garbanzo`.

To update, download the `.exe` from the latest release and use it instead of the old one. Your settings carry over.

## From source

Node 18 or newer is all the web server needs; it has no dependencies.

```bash
git clone https://github.com/marcusmaavoco/ubiquitous-garbanzo.git
cd ubiquitous-garbanzo
npm run samples          # optional: writes 20 random test images into ./media
npm run sample-video     # optional: writes a 6-second random test video (no audio)
npm start                # sorts ./media
# or
node server.js ~/Pictures/inbox
```

Then open http://127.0.0.1:3000.

| Setting | Default | Meaning |
| --- | --- | --- |
| Media folder | `./media` | Folder to sort: the first argument, else `$MEDIA_DIR`, else `./media` |
| `PORT` | `3000` | Port to listen on |
| `HOST` | `127.0.0.1` | `0.0.0.0` lets other devices connect, e.g. your phone; the app has no login, so only on a network you trust |

To run the desktop app from source: `npm install`, then `npm run desktop`. To build the Windows `.exe` on Windows: `npm run dist:win`.

## Controls

Files sitting directly in the media folder are the inbox. Each direction moves the current file into a subfolder, which is created if it doesn't exist. To change the folders, open **Swipe actions & settings** (the sliders icon). Settings are saved to `.garbanzo.json` in the media folder.

Every direction can be swiped, pressed on the keyboard, or tapped on the bottom pad. The pad is laid out like the directions themselves.

| Direction | Keys | Default action |
| --- | --- | --- |
| ← Left | `←` `A` | Move to **Trash** |
| → Right | `→` `D` | Move to **Keep** |
| ↓ Down | `↓` `S` `X` | **Undo** the last move |
| ↑ Up | `↑` `W` | **Skip**: send to the back of the queue |
| ↙ Down-left | `Z` `1` | Open the **All files** list |
| ↘ Down-right | `C` `3` | **Refresh**: rescan the inbox for new or removed files |
| ↖ Up-left | `Q` `7` | Move to **Family** |
| ↗ Up-right | `E` `9` | Move to **Work** |

In **Swipe actions & settings** (the sliders icon), set each direction to *Move to folder*, *Skip*, *Undo*, *All files*, *Refresh* or *Nothing*.

Keys that always work, whatever the directions are set to:

| Keys | Action |
| --- | --- |
| `Backspace` `Ctrl+Z` | Undo |
| `N` | Skip |
| `F` | All files |
| `H` | Show or hide the bottom controls |
| `Space` | Play or pause a video |
| `J` `L` | Seek back or forward 5 s |
| `M` | Mute or unmute |
| `R` | Refresh (rescan the inbox) |
| `?` | Help |

To trigger a direction, drag past the threshold or flick quickly. The direction's label lights up when letting go will trigger it. Tap a video to play or pause it.

**Hide the controls** with the ⌄ button in the middle of the pad, the top-bar button, or `H`. The card then gets the space. Bring the controls back with the same top-bar button or `H`. The app remembers the choice.

**All files** shows the inbox as a scrollable thumbnail grid; click a file to jump to it. The *Sorted* tab shows what was moved this session and where it went.

### Thumbnail cache

All files shows small thumbnails, never the full files. The server has no image decoder, so the browser makes each thumbnail the first time it's needed: a JPEG up to 360 px on its short side, drawn from the image or from a frame 10% of the way into a video (at most 1 second in). The browser uploads it to the server, which keeps it in `media/.garbanzo/thumbs/`. Images that pass through the swipe stack are thumbnailed in passing, at no extra download cost, so the list is often ready before you open it.

- **Shared across devices.** Thumbnails stay on the server, so a thumbnail made on a laptop is reused on a phone.
- **Survives sorting.** Each thumbnail is named after the file's name, size and modified time, not its folder. Moving a file into a folder keeps its thumbnail.
- **Cached by the browser.** Thumbnails never change, so the browser keeps them indefinitely. Browsing again downloads no thumbnails.
- **Safe to delete.** Delete `media/.garbanzo/thumbs/` at any time and thumbnails are made again as needed.

## How smooth swiping works

- **Preload buffer.** The current file and the next *N* files (4 by default, adjustable in settings) are mounted as cards and load in the background. Images are decoded ahead of time with `img.decode()`, and videos use `preload="auto"`. When a file is sorted, the next card is already fully loaded. Cards that leave the buffer release their video decoders.
- **Optimistic moves.** The card flies away at once and the move request runs in the background. Requests run one at a time, so undo always applies to a finished move. If a move fails, the card comes back.
- **Range requests.** Videos stream with HTTP `Range` support, so seeking is instant and large files never load in full.

## Supported formats

Images: jpg, jpeg, png, gif, webp, avif, bmp, svg. Videos: mp4, m4v, webm, mov, ogv, mkv. Whether a video plays depends on the browser's codecs. Files the browser can't preview can still be sorted.

## Safety

- Files only move within the media folder. Paths that try to escape it are rejected.
- If a file with the same name is already in the target folder, the moved file is renamed (`photo (1).jpg`). Nothing is overwritten.
- "Trash" is just a folder. Nothing is ever deleted.
- App data lives in `media/.garbanzo.json` (settings) and `media/.garbanzo/` (thumbnails). Both are hidden and never listed as media.

## Project layout

| Path | What it is |
| --- | --- |
| `public/` | The app's interface (HTML, CSS, JS), shared by every version |
| `lib/core.js` | Everything that touches the media folder: listing, moving, undo, settings, thumbnails |
| `server.js` | Web server: answers HTTP requests using `lib/core.js` |
| `electron/main.js` | Windows app: answers the window's requests using `lib/core.js`, with no server |
| `scripts/` | Test media generators and the icon renderer (`npm run icons`) |
| `build/` | Windows app icon |

## License

[MIT](LICENSE) © 2026 marcusmaavoco
