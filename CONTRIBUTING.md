# Contributing

Thanks for your interest in improving `whatsapp-channel`. Bug reports, fixes and documentation improvements are welcome.

## Development setup

Requirements: Node.js **22.13 or newer** (the code uses `node:sqlite`), npm and git. Tests work on macOS and Linux and mock Baileys, so no WhatsApp account is needed.

```sh
git clone https://github.com/BautyGarcia/whatsapp-channel.git
cd whatsapp-channel
npm install      # installs dependencies, applies the Baileys patch, builds dist/
npm run build    # compile TypeScript to dist/
npm test         # typecheck + unit tests
```

Useful extras: `npm run typecheck`, `npm run demo` (in-memory round trip without WhatsApp).

For manual testing, use a separate state directory so you never touch your real session, for example `WHATSAPP_CHANNEL_HOME=$(mktemp -d) WHATSAPP_CHANNEL_TRANSPORT=mock node dist/cli.js ...`. Never commit anything from `~/.claude-whatsapp/` or a `.whatsapp-links.json`.

### Baileys patch

`patches/@whiskeysockets+baileys+7.0.0.patch` fixes QR pairing in Baileys 7.0.0. It is applied on install by `scripts/apply-patches.mjs` (no extra dependencies, safe to re-run). If you change Baileys files while developing, regenerate the patch with `npx patch-package @whiskeysockets/baileys` and check that `node scripts/apply-patches.mjs` produces the same result on a fresh install.

### macOS-only parts

The `native/` meeting recorder (Swift, Core Audio process taps) and the local Voxtral/MLX transcription only work on **macOS with Apple Silicon**. You can still change and test the rest of the code on Linux; meeting unit tests do not need the recorder. The Orca background bridge LaunchAgent (`orca install`) is also macOS-specific; on Linux run `whatsapp-channel orca bridge` in the foreground.

## Pull requests

1. Open an issue first for larger changes so the approach can be discussed.
2. Create a branch from `main`.
3. Keep changes focused; match the existing TypeScript style.
4. Add or update tests for behavior changes, and run `npm run build && npm test`.
5. Update `README.md`, `docs/` and `CHANGELOG.md` when user-facing behavior changes.
6. Open the pull request and fill in the template. CI runs build, tests and `npm pack --dry-run` on Linux with Node 22.

## Reporting bugs and security issues

Use the issue templates for bugs and features. Report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
