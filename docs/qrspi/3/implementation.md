# Implementation: rswitzer/factory#3 (S-52f)

## How each criterion was proved
- AC-1 (pins): every `uses:` here is a SHA with a version comment; `scripts/check-pins.mjs` runs in `ci`; `check-pins.test.mjs` covers pinned and unpinned fixtures (tags, bare SHAs, Docker tags, a composite action, comments ignored) and the CLI exit codes.
- AC-2 (lockfile age): `scripts/check-lockfile-age.mjs` runs in `ci`; `check-lockfile-age.test.mjs` covers inexact specs, non-registry sources, a 2-day-old version failing, the `allow-fresh` bypass (Dependabot only), and the registry lookup. Run against the blog it lists 8+ packages under 7 days old and every unpinned action there (work for rswitzer/rswitzer.github.io#101).
- AC-3 (Dependabot): `.github/dependabot.yml`; `supply-chain.test.mjs` parses it.
- AC-4 (README): "Supply chain" section; tested.
- AC-5 [human]: Rachel turns on "Require actions to be pinned to a full-length commit SHA" in this repo's Actions settings.
