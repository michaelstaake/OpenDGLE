# OpenDGLE

## Versioning

- Versions are `MAJOR.MINOR.PATCH` (x.x.x), kept in `package.json` and `package-lock.json`.
- Every commit that changes something bumps the minor version by one, in the same commit: 0.1.0 → 0.2.0 → 0.3.0.
- Change the major or patch number only when the user asks.
- Bump with `npm version minor --no-git-tag-version`, which updates both files without committing or tagging.
