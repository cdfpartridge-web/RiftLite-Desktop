# RiftLite v0.9.95

Published on 23 December 2026 for Windows x64, Mac Apple Silicon and Mac Intel. [Download RiftLite](https://www.riftlite.com/download) · [Windows release](https://github.com/cdfpartridge-web/RiftLite-Desktop/releases/tag/v0.9.95) · [Mac release](https://github.com/cdfpartridge-web/RiftLite-Desktop-mac/releases/tag/mac-v0.9.95) · [Player release notes](./release-notes-v0.9.95.md)

## Atlas match reviews

An update about who went first could restart capture for a finished game and bring its review back when the next game began. RiftLite now ignores that late update and still records who goes first in a rematch in the same room. If you return to the lobby during setup, RiftLite stops recording and skips the empty review. Games with play recorded still go through review, even at 0–0.

## Verification

- Both tags point to `b50b9edca0e34a0cf28fa97cf5cc1bc53e058867`. Windows and macOS each passed 4,129 tests across 318 files. An additional Windows test replayed the original sequence of events locally.
- Both first-launch paths and the startup check passed on Windows. An isolated v0.9.94 profile retained its three game scores, match note, linked replay and recording preference after the upgrade.
- All 169 files in the Windows installer matched the tested package. Its SHA-256 is `c04450a79667c8833210a515cade8743492b934aa97f5168647e54ba5828ec29`.
- The [Mac build](https://github.com/cdfpartridge-web/RiftLite-Desktop-mac/actions/runs/51376445389) ran on an Intel Mac because Apple Silicon build machines were unavailable. It checked out the exact release tag and used the same 40-second test limit as Windows. Both architectures passed the package, signature and disk image checks. The packaged startup check ran on Intel.
- Both updater feeds, all eight public asset digests and the three buttons on the download page were verified.

Local evidence is in `output/release-v0.9.95-20261223/`.
