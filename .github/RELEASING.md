# Publishing Tiny Grand

A push to `main` tests the library, installs the packed module in a clean app and deploys the [demo](https://dohyeondk.github.io/tiny-grand). To redeploy, run [Demo and release](https://github.com/dohyeondk/tiny-grand/actions/workflows/release.yml) on `main`.

## First npm release

The `v0.3.0` tag predates the rename. Choose an unused version and update `package.json` and `package-lock.json` before publishing `tiny-grand`. Change the GitHub install command in the README and API guide to `npm install tiny-grand` for that release.

Use an npm account with two-factor authentication. From a successful `main` run, download the `release` artifact and extract it. In that directory, publish the tested tarball once.

```sh
npm login
npm publish ./tiny-grand-*.tgz --access public
```

Tag the same commit with the matching version. The workflow checks the npm tarball’s integrity and skips an identical upload before publishing the GitHub Release.

## Subsequent releases

Before the first automated publish, configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) within two days of the planned release. Run once with npm 11.15 or later.

```sh
npm trust github tiny-grand --repo dohyeondk/tiny-grand --file release.yml --env npm --allow-publish
```

Update the package version and lockfile on `main`. After the checks pass, push the matching tag from that commit.

```sh
tag="v$(node -p "require('./package.json').version")"
git tag "$tag"
git push origin "$tag"
```

Only a new version tag triggers npm publishing. The GitHub Release includes the player ZIP, minified module and checksums. If a job fails, rerun the failed jobs on the same tag.
