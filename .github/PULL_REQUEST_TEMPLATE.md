## Description

In a few sentences: what did you change, and why?

## Type of Change

- [ ] Bug fix (it fixes a problem and doesn't break anything that worked before)
- [ ] New feature (it adds something and doesn't break anything that worked before)
- [ ] Breaking change (a fix or feature that changes how something existing works)
- [ ] Documentation update

## Testing

- [ ] I added or updated tests
- [ ] All tests pass (`npm test`)
- [ ] The linter passes (`npm run lint`)

## Checklist

- [ ] The code looks like the code around it
- [ ] I read through my own changes
- [ ] I added comments where the logic is hard to follow
- [ ] I updated the docs, if they needed it
- [ ] I rebuilt `dist/` and committed it (`npm run build`). CI fails if it doesn't match `src/`
- [ ] Accessories keep their identity, or I explained below what happens to them (a new identity creates a new HomeKit switch, and the old one's room and automations are lost)
- [ ] The PR title is a Conventional Commit. It becomes the changelog entry. release-please writes CHANGELOG.md, so I didn't edit it by hand

## Related Issues

Closes #

## Additional Notes

Anything else that reviewers should know.
