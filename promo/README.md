# Saber demo video

`saber-demo.mp4`: 1:59, 1920x1080, 30 fps, H.264, silent with on-screen captions.
`saber-demo-chronophotograph.png`: the chronophotograph the extension exported during filming (shown in the video).

Filmed from the real extension (`dist/`) on an invented car-listing site (Demo Motors). No real data.

| Time | Scene |
|------|-------|
| 0:00 | Title: Saber, smart browser recorder |
| 0:07 | "Same form. Fifty cars. Every Monday." |
| 0:12 | Record a listing; steps appear live in the side panel |
| 0:25 | Ranked selectors for a step |
| 0:34 | The site gets a redesign; the replay self-heals; promote the selector that worked |
| 0:56 | Variables, a pasted sheet of three cars, chronophotograph capture on, one run per row, one checkpoint |
| 1:24 | Evidence: "Download chronophotograph", then the real .png (19 timed steps) with a close-up of the last tile |
| 1:35 | Run logs |
| 1:41 | Flow canvas |
| 1:52 | Privacy, then the end card (saber.kantongstudio.com) |

## Film it again

```bash
npm run build && node promo/kit/film.mjs promo/saber-demo.mp4
```

Run it from the repository root. It needs ffmpeg (`brew install ffmpeg`) and takes about 2 minutes. It runs in real time, so the length changes a little between takes.

- `kit/demo-site.mjs`: the invented site, with a `redesign()` switch for the self-heal scene.
- `kit/director.html`: the 1920x1080 stage (window frame, captions, cursor, camera zoom, title cards).
- `kit/film.mjs`: drives the extension, streams the tab and the panel into the stage, and encodes the MP4.

Filming uses a temporary copy of `dist/` with the page-capture permission (`<all_urls>`) granted up front, because headless Chrome cannot show the one-time prompt a real user answers when turning on step capture. `dist/` itself is not changed.

To change the wording, edit the `D("caption", ...)` and `D("card", ...)` lines in `film.mjs`.
