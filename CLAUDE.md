# OpenDGLE

## Versioning

- The version lives in `package.json` (and `package-lock.json`), written as `0.MINOR.0`. It started at 0.1.0.
- Every commit that changes something bumps the minor version by one, in the same commit: 0.1.0 → 0.2.0 → 0.3.0.
- Bump with `npm version minor --no-git-tag-version`, which updates both files without committing or tagging.
