# Releasing

Releases are cut by a maintainer only. Automation and coding agents must not
create, move, or delete git tags or GitHub releases, and must not dispatch the
publish workflows (`build-multiarch.yml`, `cli-publish.yml`,
`recorder-publish.yml`).

## Release tags

- Release tags are annotated and signed with a key listed in
  `.github/release-allowed-signers` on `main`.
- Each tag-triggered publish workflow runs a "Require signed annotated release
  tag" step first. Lightweight, unsigned, or unlisted-key tags fail there, and
  every later job in that workflow is blocked.
- The signers file is read from `main`, not from the tagged commit, so a tag
  cannot add its own key.
- Manual `cli-publish.yml` and `recorder-publish.yml` runs only proceed as
  dry runs unless they run on a signed tag.

## GitHub releases

`cli-publish.yml` and `recorder-publish.yml` create the GitHub Release for their
tag after a successful publish. Pushing the signed tag is the only manual step;
do not create releases by hand for those tags.

## Creating a release tag

```bash
git tag -s v<version> -m "v<version>" <commit>
git push origin v<version>
```

Check the tag before pushing:

```bash
git cat-file -t refs/tags/v<version>   # must print: tag
git verify-tag refs/tags/v<version>    # must print: Good "git" signature
```

## App and worker releases

Stable app and worker releases use `v<version>` tags; `v<version>-canary.<n>`
tags are prereleases built from `main`.

1. In one PR, set the version in every location the "Require stable tag to
   match all version locations" step checks: `app/package.json`,
   `worker/package.json` (run `npm version <version> --no-git-tag-version` in
   each so the lockfiles follow), and every `SUPERCHECK_VERSION` default in
   `deploy/docker/*.yml`. Update `SUPERCHECK_VERSION_DEFAULT` in
   `deploy/docker/install.sh`, the install and upgrade examples in
   `deploy/docker/*.md` and `docs/content/docs/app/deployment/`, and date the
   `CHANGELOG.md` section. Run `./deploy/docker/validate.sh`.
   `CHANGELOG.md` is the single source of release notes, and supercheck.io/changelog
   renders it. Write it for Cloud users: features, behaviour changes and notable
   fixes they will notice, one short line each. Leave out internal and self-hosted
   detail (settings, queues, Compose, upgrade steps); breaking self-hosted upgrade
   steps go in the Upgrade section of `docs/content/docs/app/deployment/self-hosted.mdx`.
2. Merge the PR (squash; the tag must point at the commit on `main`). The merge
   starts `docs-deploy.yml`, and until the images are published the documented
   version cannot be pulled. Cancel that docs run and start it again with
   `gh workflow run docs-deploy.yml` after step 3 has pushed the images.
3. Create and push the signed tag on the merged commit (see "Creating a release
   tag"). `build-multiarch.yml` certifies the release, builds the images, runs
   the Compose E2E gate (`compose-e2e.yml`) against them, and only then tags and
   signs them (`latest` only for stable tags).
4. For a stable tag, after the images are published, create the GitHub Release.
   Its notes are the version's `CHANGELOG.md` section, with no link to the website,
   the same shape as the CLI and Recorder releases, whose workflows build their
   notes from `cli/CHANGELOG.md` and `recorder/CHANGELOG.md`. Canary tags get no
   GitHub Release: `CHANGELOG.md` has no section for them. No workflow creates
   releases for `v*` tags, so run (replace the version). It reads the changelog
   from the tag itself and stops if the section is missing:

   ```bash
   v=1.8.0
   notes=$(git show "v$v:CHANGELOG.md" | awk -v v="$v" 'index($0, "## [" v "]") == 1 { f=1; next } f && /^## \[/ { exit } f { print }')
   if [ -n "${notes//[[:space:]]/}" ]; then
     printf '%s\n' "$notes" | gh release create "v$v" -R supercheck-io/supercheck --verify-tag --title "v$v" --latest --notes-file -
   else
     echo "CHANGELOG.md at v$v has no section for $v" >&2
   fi
   ```
