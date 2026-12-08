# Contributing to homebridge-concert

Thank you for your interest in contributing! This guide will help you get started.

## Getting Started

You need **Node.js 22, 24, or 26** (the version range the plugin declares in `engines`). CI runs the test suite on Node 22, 24, and 26, so anything you land must pass on all three.

1. Fork the repository
2. Clone your fork:
   ```bash
   git clone https://github.com/YOUR_USERNAME/homebridge-concert.git
   cd homebridge-concert
   ```
3. Install dependencies:
   ```bash
   npm install
   ```
4. To try the plugin against a receiver, see [Run it in Homebridge](DEVELOPMENT.md#run-it-in-homebridge).

## Development Workflow

### Running Tests

```bash
npm test              # Run all tests with coverage
npm run lint          # Check code style
npm run lint:fix      # Auto-fix style issues
npx tsc --noEmit -p tsconfig.test.json  # src + tests
```

### Code Style

- Use `const`/`let`, never `var`
- Use async/await over raw Promises
- Add JSDoc comments for public functions
- Follow existing code patterns

### Making Changes

1. Create a branch named `<type>/<short-description>`, using the same type as the PR title:
   ```bash
   git checkout -b feat/mute-switch
   ```
2. Make your changes
3. Add/update tests
4. Ensure all tests pass: `npm test` (coverage must stay >= 80%)
5. Ensure linting passes: `npm run lint`
6. Rebuild and commit the compiled output: `npm run build`, then commit any changes under `dist/`. `dist/` is intentionally tracked in git so installing from a git URL works, and CI fails if it drifts from `src/`.
7. Commit with a descriptive message

### Commit Messages

Follow [Conventional Commits](https://www.conventionalcommits.org). PR titles drive automated releases via release-please, so use prefixes like:

- `feat:` - New feature (minor release)
- `fix:` - Bug fix (patch release)
- `perf:` - Performance improvement (patch release)
- `docs:` - Documentation only
- `test:` - Test changes
- `refactor:` - Code refactoring
- `chore:` - Tooling and dependencies
- `ci:` - Workflow changes

Only `feat:`, `fix:` and `perf:` release. A `!` after the type, or a `BREAKING CHANGE:` footer, releases a major version.

Example: `feat: add a mute switch`

The PR title is the changelog entry. Squash merge makes that title the commit release-please reads. See [RELEASING.md](RELEASING.md).

## Pull Request Process

1. Update documentation if needed
2. Ensure CI passes (tests, linting)
3. Request review from maintainers

> `CHANGELOG.md` is generated automatically by release-please from your Conventional Commit / PR titles — do not edit it by hand. See [RELEASING.md](RELEASING.md).

### PR Checklist

- [ ] Tests added/updated
- [ ] Linting passes
- [ ] `dist/` rebuilt and committed (`npm run build`)
- [ ] Documentation updated
- [ ] PR title is a Conventional Commit, because squash merge makes it the changelog entry

## Adding Device Support

See [DEVELOPMENT.md](DEVELOPMENT.md#adding-new-capabilities) for details on adding accessory types and protocol capabilities beyond the current power, volume-preset, and source-preset switches.

## Reporting Bugs

Use the GitHub issue template. Include:
- Homebridge version
- Plugin version
- Node.js version
- Receiver model, and whether Control is IP and Standby Mode is IP and HDMI ON
- Which switch (power, volume preset, or source preset) and which zone
- The Concert platform block, with the host replaced by `198.51.100.50`
- Steps to reproduce
- Expected vs actual behavior
- Relevant logs

## Feature Requests

Open an issue with:
- Clear description of the feature
- Use case / why it's needed
- Any implementation ideas

## Questions?

Check [existing issues](https://github.com/tbaur/homebridge-concert/issues) first, and open a new one if your question is not already covered.

---

Thank you for contributing! 🎉
