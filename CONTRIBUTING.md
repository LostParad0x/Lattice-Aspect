# Contributing to Lattice Aspect

Bug reports and ideas are welcome: open an [issue](../../issues). Say what you did, what you expected and what happened,
with the version from Settings. Leave out keys, session transcripts and anything private.

**Code contributions are not open yet.** The terms for them are still being decided, so pull requests will be closed
without review for now. You are free to fork and change the program under its [licence](LICENSE).

Report a security problem privately, never in an issue: [SECURITY.md](SECURITY.md).

## Set up

You need Windows 11, Node.js 22.13 or later, and Git.

```bash
npm install
npm run dev
```

`npm run dev` serves the page with hot reload on 4870 and the service on 4871. **Close any Lattice Aspect you use first**,
or run your copy with a data folder of its own:

```bash
npm run build
npm start -- --data C:\Temp\lattice-dev --port 4890
```

[docs/SAMPLE-SETUP.md](docs/SAMPLE-SETUP.md) makes a sample project to try things on.

A small Rust program, `native/lattice-process-broker`, starts and stops the processes the app owns. The installer and some of
the tests need it: install [Rust](https://rustup.rs) with the MSVC toolchain, then run `npm run build:broker`.

## Checks

| Command | What it runs |
| --- | --- |
| `npm run check:changed` | Typecheck, lint and the tests your change reaches |
| `npm run check:fast` | Typecheck, lint and most tests, in a few minutes; builds nothing |
| `npm run check:isolated` | Everything, with the builds, on a copy of the checkout |

The tests start real programs and watch processes, so a busy PC can fail one that is fine. Run it again by name
(`npx vitest run path/to/file.test.ts`) before you chase it.

## House rules

1. **Do not run a formatter over the repository.** The code is hand-formatted: single quotes and wide lines.
2. **The service stays on loopback**, with its host guard, the page key on every change and the path scoping in
   `server/lib/paths.ts`.
3. **Never read or store a person's sign-in.** Tests use fixtures.
4. **Say what reaches the network.** Every file with a call that can leave the PC is listed in
   [docs/NETWORK.md](docs/NETWORK.md), and a test checks it.
5. **Tests start stand-ins, never a real agent**, and stop only the processes they started.
6. **Made-up values only** in tests and documents: `C:\Users\someone`, `example.com`, `100.64.0.x`.
7. **Colours come from the theme**, never a literal in a stylesheet: [docs/THEMES.md](docs/THEMES.md).

Some comments name working notes, dates and decisions from before the source was published. Those notes are not in this
repository, and nothing in the program needs them.
