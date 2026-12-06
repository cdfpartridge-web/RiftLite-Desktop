# RiftLite v0.9.94

Published on 6 December 2026 for Windows x64, Mac Apple Silicon and Mac Intel. [Download RiftLite](https://www.riftlite.com/download) · [Windows release](https://github.com/cdfpartridge-web/RiftLite-Desktop/releases/tag/v0.9.94) · [Mac release](https://github.com/cdfpartridge-web/RiftLite-Desktop-mac/releases/tag/mac-v0.9.94) · [Player release notes](./release-notes-v0.9.94.md).

## Verification

- Both release tags point to `7140ef562787c7bf5542dd2ae6d2e9a9d8fd0c67`. Windows and native macOS passed 4,125 desktop tests across 318 files. [Native Mac build](https://github.com/cdfpartridge-web/RiftLite-Desktop-mac/actions/runs/47696002786)
- Both first-launch paths opened in the Windows package. A test profile created in v0.9.93 retained its three game scores, match note, linked replay and recording preference when opened in v0.9.94.
- The Windows installer payload matched the tested app across all 169 files. Its SHA-256 is `b99d8e0ab9088a681382d1ebb5f1b93981dd565642b928d888e1c5910fc271ac`.
- Both Mac archives passed the native package, code signature, architecture, disk image and startup checks. The public updater manifests and all eight release asset digests were verified. The three buttons on the download page resolved to the new installers.

Local evidence is in `output/release-v0.9.94-20261206/`.
