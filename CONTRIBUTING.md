# Contributing to homebridge-concert

Thanks for helping out. This page gets you started.

## Getting Started

You need **Node.js 22, 24, or 26**, which is the range that the plugin declares in `engines`. CI runs the tests on Node 22, 24, and 26, so your change has to pass on all three.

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
4. If you want to try the plugin with a receiver, see [Run it in Homebridge](DEVELOPMENT.md#run-it-in-homebridge).

## Development Workflow

### Running Tests

```bash
npm test              # Run all tests with coverage
npm run lint          # Check code style
npm run lint:fix      # Auto-fix style issues
npx tsc --noEmit -p tsconfig.test.json  # src + tests
```

### Code Style

- Use `const` or `let`, never `var`
- Use async/await instead of raw Promises
- Add JSDoc comments to public functions
- Write code that looks like the code around it

### Making Changes

1. Create a branch named `<type>/<short-description>`, with the same type as the PR title:
   ```bash
   git checkout -b feat/mute-switch
   ```
2. Make your change
3. Add or update tests
4. Make sure that all tests pass: `npm test` (coverage has to stay at 80% or higher)
5. Make sure that the linter passes: `npm run lint`
6. Rebuild with `npm run build`, then commit any changes under `dist/`. `dist/` is in git on purpose, so that people can install from a git URL. CI fails if it doesn't match `src/`.
7. Commit with a message that says what you changed

### Commit Messages

Use [Conventional Commits](https://www.conventionalcommits.org). release-please makes the releases from the PR titles, so start yours with one of these prefixes:

- `feat:` - New feature (minor release)
- `fix:` - Bug fix (patch release)
- `perf:` - Performance improvement (patch release)
- `docs:` - Documentation only
- `test:` - Test changes
- `refactor:` - Code refactoring
- `chore:` - Tooling and dependencies
- `ci:` - Workflow changes

Only `feat:`, `fix:` and `perf:` make a release. If you add a `!` after the type, or a `BREAKING CHANGE:` footer, it's a major release.

Example: `feat: add a mute switch`

Your PR is squashed into one commit, and its title becomes the commit message. release-please reads that message and uses it as the changelog entry. See [RELEASING.md](RELEASING.md).

## Pull Request Process

1. Update the docs, if your change needs it
2. Make sure that CI passes (tests and linting)
3. Ask a maintainer for a review

> release-please writes `CHANGELOG.md` from the Conventional Commit and PR titles, so don't edit it by hand. See [RELEASING.md](RELEASING.md).

### PR Checklist

- [ ] I added or updated tests
- [ ] The linter passes
- [ ] I rebuilt `dist/` and committed it (`npm run build`)
- [ ] I updated the docs
- [ ] The PR title is a Conventional Commit, because the squash merge makes it the changelog entry

## Adding Device Support

Right now, the plugin has switches for power, volume presets, and source presets. [DEVELOPMENT.md](DEVELOPMENT.md#adding-new-capabilities) explains how to add more accessory types and more of the protocol.

## Reporting Bugs

Please use the GitHub issue template, and include:
- Your Homebridge version
- The plugin version
- Your Node.js version
- Your receiver model, and whether Control is IP and Standby Mode is IP and HDMI ON
- Which switch has the problem (power, volume preset, or source preset), and which zone it's for
- Your Concert platform block, with the host replaced by `198.51.100.50`
- How to reproduce the problem
- What you expected, and what happened instead
- The log lines that belong to the problem, after you remove what [SECURITY.md](SECURITY.md#configuration-handling) lists

## Feature Requests

Open an issue, and tell us:
- What the feature should do
- What you'd use it for, and why you need it
- How you'd build it, if you have an idea

## Questions?

Look through the [existing issues](https://github.com/tbaur/homebridge-concert/issues) first. If your question isn't there, open a new one.

---

Thanks for contributing.
