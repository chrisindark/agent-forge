---
name: release-version
description: Standard operating procedure for version bumping, updating changelogs, verifying documentation integrity, running release gates, and packaging Agent Forge.
---

# Release and Versioning in Agent Forge

Agent Forge follows SemVer semantics (`0.y.z` during pre-1.0 milestone phases, `x.y.z` thereafter). Every release requires strict validation against verification gates and capability documentation.

## 1. Pre-Release Checklist

1. **Verify Quality Gates**: Ensure all automated checks pass cleanly:
   ```bash
   npm run typecheck
   npm test
   npm run build
   npm run docs:check
   ```
2. **Update Documentation**:
   - Update `CHANGELOG.md` with new features under `[Unreleased]` moved to a dated release header `## [X.Y.Z] - YYYY-MM-DD`.
   - If `CHANGELOG.md` exceeds 15KB, archive historical releases into `CHANGELOG.archive.md`.
   - Verify that test counts and milestone statuses in `README.md` and `docs/ROADMAP.md` match reality.
3. **Bump Version in `package.json`**:
   - Increment `version` in `package.json` to the target version.
4. **Inspect Package Tarball**:
   - Run a dry-run package creation to ensure no dev artifacts or private credentials leak:
   ```bash
   npm pack --dry-run
   ```

## 2. Release Execution

```bash
# 1. Stage and commit release changes
git add package.json CHANGELOG.md docs/ README.md
git commit -m "release: vX.Y.Z"

# 2. Tag the release
git tag "vX.Y.Z"

# 3. Build production distribution
npm run build

# 4. Publish package (when ready)
npm publish --access public
```

## 3. Post-Release Verification

- Check that the published package resolves cleanly in a consumer environment with Node >= 20.
- Ensure git tags are pushed upstream.
