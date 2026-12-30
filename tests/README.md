# Tests

```bash
npm test               # all tests with coverage
```

- The tests must run with `NODE_ENV=test`. `tests/setup.js` stops them if they don't.
- They never use the network. The TCP client accepts a `createConnection` from outside, and the unit tests give it a fake socket.
- Coverage has to be at least 80% (branches/functions/lines/statements). It counts all of the source, except type declarations and three files that only re-export.
- A fake has to behave like the real object. [DEVELOPMENT.md](../DEVELOPMENT.md#testing) describes the times when one didn't, and hid the path that its test was supposed to cover.
