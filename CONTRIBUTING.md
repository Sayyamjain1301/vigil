# Contributing

```bash
git clone <your fork> && cd vigil
npm install
npm test          # builds, then runs the full suite (needs Node >= 24)
npm run typecheck
```

- Services live in `src/services/*` and never import the HTTP layer; routes live in `src/http/routes/*`.
- Every route is declared once with `router.add({...})`; the OpenAPI document is generated from those declarations, so keep `summary`, `body` and `query` accurate.
- Add a test for each behaviour change. Tests spin up real local HTTP servers (see `test/helpers.ts`) rather than mocking `fetch`.
- Keep commits focused and describe *why* in the message.
