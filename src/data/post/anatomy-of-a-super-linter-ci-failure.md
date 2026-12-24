---
publishDate: 2026-12-24T21:30:00+01:00
title: 'Anatomy of a super-linter CI Failure: black, flake8 and a 403 in One Log'
excerpt: 'A single red GitHub Actions run can hide three completely different problems. This post dissects one real github/super-linter@v5 failure line by line, …'
category: 'CI'
tags: ['super-linter', 'black', 'flake8', 'github-actions', 'podman', 'linting', 'python']
author: 'Mihai Idu'
---

A single red GitHub Actions run can hide three completely different problems. This post dissects one real `github/super-linter@v5` failure line by line, reproduces every finding locally in a container with the exact pinned toolchain, fixes the code, and then hardens the workflow so the whole class of failure goes away.

**Audience:** Platform/DevOps engineers and Python developers wiring linting into CI | **Evidence level:** Local reproduction with the pinned toolchain | **Versions:** super-linter v5.0.0 (black 23.3.0, flake8 6.0.0)

## Table of Content - Anatomy of a super-linter CI Failure

- [The failing pipeline](#1-the-failing-pipeline)
- [Triage: three failures in one log](#2-triage-three-failures-in-one-log)
- [black would reformat the file](#3-black-would-reformat-the-file)
- [flake8 E501 and the 120 character limit](#4-flake8-e501-and-the-120-character-limit)
- [The 403 from the GitHub Status API](#5-the-403-from-the-github-status-api)
- [Reproducing the failure locally](#6-reproducing-the-failure-locally)
- [The fix](#7-the-fix)
- [Verifying the fix](#8-verifying-the-fix)
- [Hardening recommendations](#9-hardening-recommendations)
- [TL;DR checklist](#10-tldr-checklist)

## 1. The failing pipeline

The setup is common enough: a repository with a Python analysis script (`scripts/analyze_github_profile.py`) and a Code Quality workflow that runs [super-linter](https://github.com/super-linter/super-linter), GitHub's multi-language linting container, over the whole code base. The relevant step:

```yaml
- name: Run Super-Linter
  uses: github/super-linter@v5
  env:
    DEFAULT_BRANCH: main
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
    VALIDATE_ALL_CODEBASE: true
    VALIDATE_PYTHON_BLACK: true
    VALIDATE_PYTHON_FLAKE8: true
    VALIDATE_JAVASCRIPT_ES: true
    VALIDATE_TYPESCRIPT_ES: true
    VALIDATE_JAVA: true
    VALIDATE_GO: true
```

And the run dies like this:

```text
2026-11-07 10:36:34 [ERROR]   Found errors in [black] linter!
2026-11-07 10:36:34 [ERROR]   Error code: 1. Command output:
...
would reformat /github/workspace/scripts/analyze_github_profile.py

Oh no! 💥 💔 💥
1 file would be reformatted.
2026-11-07 10:36:34 [ERROR]   Found errors in [flake8] linter!
2026-11-07 10:36:34 [ERROR]   Error code: 1. Command output:
/github/workspace/scripts/analyze_github_profile.py:180:121: E501 line too long (128 > 120 characters)
2026-11-07 10:36:35 [ERROR]   ERRORS FOUND in PYTHON_BLACK:[1]
2026-11-07 10:36:35 [INFO]   ERROR! Failed to call GitHub Status API!
2026-11-07 10:36:35 [INFO]   ERROR:[curl: (22) The requested URL returned error: 403]
2026-11-07 10:36:35 [ERROR]   ERRORS FOUND in PYTHON_FLAKE8:[1]
2026-11-07 10:36:35 [INFO]   ERROR! Failed to call GitHub Status API!
2026-11-07 10:36:35 [INFO]   ERROR:[curl: (22) The requested URL returned error: 403]
2026-11-07 10:36:35 [FATAL]   Exiting with errors found!
```

## 2. Triage: three failures in one log

Reading the log bottom-up, the `[FATAL] Exiting with errors found!` line is the summary of two linter failures, and the 403s are a third, independent problem. Three distinct findings:

1. **black** rejects the formatting of `scripts/analyze_github_profile.py` and produces a diff (`ERRORS FOUND in PYTHON_BLACK:[1]`)
2. **flake8** reports a single violation: `E501 line too long (128 > 120 characters)` at line 180, column 121 (`ERRORS FOUND in PYTHON_FLAKE8:[1]`)
3. **super-linter cannot post commit statuses** — two `curl ... 403` errors against the GitHub Status API

Two more triage details worth extracting before touching any code:

- The `docker run` line that super-linter emits shows every environment variable it received, which tells you exactly which linters were enabled. In this run only the six `VALIDATE_*` flags set to `true` were active, which is why `PYTHON_PYLINT`, `PYTHON_MYPY` and friends never appeared — an explicit opt-in list restricts the run to that list.
- The image banner reports `Image Creation Date: 2023-04-10` for `super-linter:v5.0.0`. That date matters later: the toolchain inside is pinned to April 2023 versions (`black 23.3.0`, `flake8 6.0.0`), regardless of when the workflow runs.

## 3. black would reformat the file

black's section of the log contains a unified diff, and every hunk is a line-length decision. black's default line length is **88 characters**, and it is not a linter you argue with — it is a formatter, and its whole value is being non-negotiable.

**Hunk 1 — joining a condition.** The original code split a generator condition over two lines:

```python
active_originals = sum(
    1
    for repo in originals
    if repo.get("pushed_at")
    and parse_iso8601(repo["pushed_at"]) >= six_months_ago
)
```

black joins the condition onto one line because the result fits:

```python
active_originals = sum(
    1
    for repo in originals
    if repo.get("pushed_at") and parse_iso8601(repo["pushed_at"]) >= six_months_ago
)
```

That line is **87 characters** — one below the limit. A human wrote this defensively, splitting at an operator the way PEP 8 suggests for long conditions; black simply prefers the joined form whenever the result stays within 88 characters. Nobody was "wrong"; the file just wasn't black-formatted.

**Hunk 2 — splitting a dict entry.** The second hunk goes the other way. The original line:

```python
"originals_without_topics": sum(1 for r in originals if not (r.get("topics") or [])),
```

is **93 characters** at 8 spaces of indentation — five over the limit — so black rewrites it into the wrapped form:

```python
"originals_without_topics": sum(
    1 for r in originals if not (r.get("topics") or [])
),
```

The lesson from the two hunks: you do not "fix" black findings by hand. You run `black .`, commit the result, and let CI verify it. Every hand-formatted file will eventually produce one of these diffs.

## 4. flake8 E501 and the 120 character limit

The flake8 section has a single finding:

```text
scripts/analyze_github_profile.py:180:121: E501 line too long (128 > 120 characters)
```

Line 180 builds a report line with an f-string:

```python
f"- **Repository quality (estimated):** {report['estimated_gitscore_repo_quality']}/{report['estimated_gitscore_max']}",
```

Measured, the line is **128 characters**. Two questions matter: why 120, and why did black not catch it?

**Where the 120 comes from.** flake8's own default line length is 79. The 120 in the error is super-linter's doing: it ships its own default configuration for flake8 (in the `TEMPLATES` directory inside the image) that sets `max-line-length = 120` and ignores `E203`, a sensible pairing with black, which slices strings in ways `E203` dislikes. Your repository can override this file — see [Hardening recommendations](#9-hardening-recommendations) — but unless you provide your own config, the bundled one is the contract CI enforces.

**Why black did not catch it.** black's job is to reformat what it can and report files it _would_ change. A long string literal is still a string literal — black will not invent a split for a single f-string expression that does not fit, because breaking inside `{...}` changes semantics. So the line survives black's reformat (black 23.3.0 leaves it untouched) and lands in flake8's territory: 128 > 120.

That is the actual root cause of both findings: **the file was never checked against the CI toolchain's two line-length contracts** — 88 for black's reformatting and 120 for flake8's hard limit. A line can satisfy one, both, or — as here — neither, and only running the real tools catches it.

## 5. The 403 from the GitHub Status API

After each linter failure, super-linter tries to mark the commit with a red status via the GitHub Status API, and gets:

```text
ERROR! Failed to call GitHub Status API!
ERROR:[curl: (22) The requested URL returned error: 403]
```

This is a permissions bug in the workflow, not in the code. super-linter authenticates with `GITHUB_TOKEN`, and that token's scopes are set by the workflow's own `permissions:` block. This one read:

```yaml
permissions:
  contents: read
  security-events: write
  actions: read
```

No `statuses: write`. And the moment a workflow declares _any_ `permissions:` key, every undeclared scope is set to `none` — so the Status API call is correctly rejected with 403.

Two things to keep in perspective:

- The 403 is a **red herring for the build failure**. The lint errors had already failed the run (`[FATAL] Exiting with errors found!` comes from linter exit codes, not from the status call). All the 403 costs you is the red X on the commit in the GitHub UI.
- It is still worth fixing. The current super-linter documentation is explicit about it: to report status checks, grant the token `statuses: write`.

## 6. Reproducing the failure locally

You do not need a failing CI run to work on a failing CI run. Everything super-linter reported can be reproduced offline in a container, using the exact tool versions pinned inside the `super-linter:v5.0.0` image: **black 23.3.0** and **flake8 6.0.0**.

### 6.1 Snapshot the failing commit

The failing run tells you the commit it built (`GITHUB_SHA` in the log). Extract that exact version of the file — no guessing about what the code looked like:

```bash
git show 332b90e926ba0dde176516ab2db92a09c7046eb8:scripts/analyze_github_profile.py \
  > /tmp/repro/scripts/analyze_github_profile.py
```

### 6.2 Minimal reproduction with the pinned tools

```bash
podman run --rm -v /tmp/repro:/repro -w /repro docker.io/library/python:3.11-slim bash -c '
  pip install -q black==23.3.0 flake8==6.0.0

  black --check --diff scripts/analyze_github_profile.py
  echo "black exit code: $?"

  flake8 --max-line-length=120 --extend-ignore=E203 scripts/analyze_github_profile.py
  echo "flake8 exit code: $?"
'
```

The output is byte-identical to the CI log. black produces the same two hunks and its signature complaint:

```text
would reformat scripts/analyze_github_profile.py

Oh no! 💥 💔 💥
1 file would be reformatted.

black exit code: 1
```

and flake8 reports exactly the finding that failed CI:

```text
scripts/analyze_github_profile.py:180:121: E501 line too long (128 > 120 characters)
flake8 exit code: 1
```

### 6.3 Running the real super-linter container

The pinned-tool repro is faithful, but you can also run the exact CI container itself — banner and all:

```bash
podman run --rm \
  -v "$PWD:/github/workspace" -w /github/workspace \
  -e RUN_LOCAL=true \
  -e DEFAULT_BRANCH=main \
  -e VALIDATE_ALL_CODEBASE=true \
  -e VALIDATE_PYTHON_BLACK=true \
  -e VALIDATE_PYTHON_FLAKE8=true \
  -e GITHUB_WORKSPACE=/github/workspace \
  ghcr.io/github/super-linter:v5.0.0
```

Two v5 gotchas hiding in that command: `RUN_LOCAL=true` switches super-linter to local mode (no GitHub API calls), and you must set `GITHUB_WORKSPACE` explicitly — the container checks that variable, and without it you get `[FATAL] Provided volume is not a directory!` even though your mount is fine.

The output ends exactly like the CI run:

```text
2026-12-24 20:44:19 [ERROR]   ERRORS FOUND in PYTHON_BLACK:[1]
2026-12-24 20:44:19 [ERROR]   ERRORS FOUND in PYTHON_FLAKE8:[1]
2026-12-24 20:44:19 [FATAL]   Exiting with errors found!
```

One detail differs, and it proves the 403 analysis from earlier: there is no Status API error in the local run, because in local mode super-linter never talks to the GitHub API. The 403 exists only where a token with restricted scopes is involved.

That is the point of doing triage this way: once you can produce the CI failure on your own machine in seconds, you can iterate on the fix without pushing commits to see what happens.

## 7. The fix

Three small changes, matching what black itself would write plus one manual split:

```diff
     active_originals = sum(
         1
         for repo in originals
-        if repo.get("pushed_at")
-        and parse_iso8601(repo["pushed_at"]) >= six_months_ago
+        if repo.get("pushed_at") and parse_iso8601(repo["pushed_at"]) >= six_months_ago
     )
```

```diff
-        "originals_without_topics": sum(1 for r in originals if not (r.get("topics") or [])),
+        "originals_without_topics": sum(
+            1 for r in originals if not (r.get("topics") or [])
+        ),
```

```diff
-        f"- **Repository quality (estimated):** {report['estimated_gitscore_repo_quality']}/{report['estimated_gitscore_max']}",
+        f"- **Repository quality (estimated):** "
+        f"{report['estimated_gitscore_repo_quality']}/{report['estimated_gitscore_max']}",
```

The first two are literally `black .` output — do not hand-craft them. The third is the one judgement call: the 128-character f-string is split into two adjacent f-strings, which Python concatenates at compile time. It reads naturally, stays under 120, and black leaves it alone.

## 8. Verifying the fix

Same container, same pinned versions, against the fixed file:

```text
$ black --check scripts/analyze_github_profile.py
All done! ✨ 🍰 ✨
1 file would be left unchanged.
black exit code: 0

$ flake8 --max-line-length=120 --extend-ignore=E203 scripts/analyze_github_profile.py
flake8 exit code: 0
```

Both linters pass, and because the verification toolchain is identical to the one inside `super-linter:v5.0.0`, the CI result is not in doubt. Push, and the pipeline goes green.

## 9. Hardening recommendations

Fixing the file fixes the incident. The following changes fix the _class_ of incident:

**Grant the token what it needs.** Add `statuses: write` to the workflow's `permissions:` block so super-linter can mark commits, or explicitly disable status posting if you do not use it.

```yaml
permissions:
  contents: read
  statuses: write
```

**Make the line-length contract explicit and singular.** Two implicit limits (black's 88, flake8's 120) surprised the author. Pin them in the repository instead of inheriting super-linter's bundled defaults: drop your own files into `.github/linters/` (the `LINTER_RULES_PATH`), for example a `.python-black` for black's configuration and a `.flake8` that sets `max-line-length` deliberately. Bonus: local editors and CI then enforce the same numbers.

**Upgrade super-linter itself.** `v5.0.0` was built in April 2023 and is four major versions behind. The project now lives at `super-linter/super-linter`, the current release line is v9, and several breaking changes shipped along the way (removed linters such as nbqa, changed configuration-file handling for stylelint and jscpd). The upgrade is not a one-line tag bump — read the release notes for v6 through v9 first — but staying on 2023 tooling means every new linter rule and bugfix since then is missing from your quality gate. Pin the new version by tag or digest rather than floating on a major tag.

**Keep the toolchain reproducible.** The five-minute container reproduction above works because the linter versions are known. Whatever your repo's toolchain is, keep a one-command way to run it locally — a container, a pre-commit config, a Makefile target — so "fix it and verify" never requires a CI round trip.

## 10. TL;DR checklist

1. Read the log bottom-up: the `[FATAL]` line aggregates linter exit codes; everything above it is detail.
2. black findings are fixed by running `black .`, never by hand.
3. `E501 (128 > 120)` — the 120 comes from super-linter's bundled flake8 config, not from flake8 itself.
4. A 403 from the Status API means the workflow's `permissions:` block is missing `statuses: write` (and any declared `permissions:` key sets undeclared scopes to `none`).
5. Reproduce with the pinned versions (`black==23.3.0`, `flake8==6.0.0`) in a container before pushing.
6. Then harden: explicit line-length config in `.github/linters/`, correct token permissions, and a current super-linter release.
