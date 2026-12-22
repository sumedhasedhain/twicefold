# Contributing

You need Node.js 24 and, for one test, `openssl` on the path.

```sh
npm ci
npm run check
```

- A change in behaviour needs a test. A new kind of bug needs a planted example in `examples/buggy-server.ts` and an entry in `CAUGHT_BY` in `test/run.test.ts`.
- A run that cannot tell must be inconclusive. Never report a violation without an observation that proves it.
- Cite the source of a new rule in `docs/rules.md`.
- Runtime dependencies are not accepted without a strong reason.
- `npm run evidence` records the demo output again. The tests use ports 4107 and 4207.
