# DebugMem

[![CI](https://github.com/niufangze/debugmem/actions/workflows/ci.yml/badge.svg)](https://github.com/niufangze/debugmem/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Telemetry: none](https://img.shields.io/badge/telemetry-none-brightgreen.svg)](PRIVACY.md)
[![Runtime deps: 0](https://img.shields.io/badge/runtime%20deps-0-brightgreen.svg)](extension/package.json)
[![Tests: 243](https://img.shields.io/badge/tests-243%20green-brightgreen.svg)](CONTRIBUTING.md)

**A local-first memory for debugging.** It records how you fixed each error, and next time the same
class of error appears, it puts that fix in front of you — with a measurable answer to "did this
actually help?".

> [中文说明](README.zh-CN.md) · The extension UI is currently Chinese-only (i18n is on the roadmap).

---

## The problem

Every Python error you fix goes through the same cycle: read the traceback → guess → search → change
→ run → repeat. After you're done, **nothing is kept**. Next month the same `KeyError` in the same
module sends you down the same path from zero. The knowledge lived in the debugging session and died
with it.

Existing tools don't close that gap: a linter knows the *syntax* rule but not *your* fix; a chat
assistant starts a new conversation every time; a snippet manager needs manual curation (which nobody
does).

## What DebugMem does

| Step | Without it | With it |
|---|---|---|
| Second occurrence of a known error | Debug from scratch | The previous fix is one click away, attached to the error line |
| Recording a fix | Manual note (2–4 min, so it never happens) | Automatic: error → edit → re-run passes → stored |
| Turning experience into a checklist | Never | Optional LLM induction, **every entry human-approved** |
| Knowing whether it helped | Vibes | Counterfactual: a deterministic control group gets no hint |

## Four memory layers

```
L1  interaction traces   the actual error + your diff + the code around it
L2  policies             many traces compressed into an executable check path   (human-approved)
L3  world facts          what usually holds in *this* project (with falsifiers)
    Skill                a policy turned into steps + termination + a non-applicable boundary
```

Each layer has a **removal** path: L1 dedupes by signature, L2 is superseded, L3 expires when its
supporting data no longer holds, skills degrade after consecutive failures and retire after more.

## Quick start

**Install from [Releases](https://github.com/niufangze/debugmem/releases)** — download
`debugmem-*.vsix`, then in VS Code: Extensions panel → `...` (top-right) → *Install from VSIX* → reload.

> Distribution is **GitHub-only**: there is no Marketplace listing, no account to sign up for, no
> review queue. Every release ships the `.vsix` as an asset.

Then:

1. Open a Python folder and use an integrated terminal with Shell Integration
   (PowerShell / bash / zsh / fish — **not `cmd.exe`**).
2. Debug normally. Every crash + fix becomes a trace.
3. Run `DebugMem: 效果报告` (effect report) at any time to see how far the evidence goes.

No account, no telemetry, no network calls — except when *you* invoke policy induction, which calls
the language model already available in your editor after showing you exactly what will be sent.

## Repository layout

```
extension/     the VS Code extension (TypeScript, zero runtime dependencies)
docs/          design docs: review, feasibility evidence, plan, project book, release process
corpus/        buggy/fixed corpora used to grow L1 and to test the pipeline end to end
probes/        verification probes (parser coverage, tokenizer, retrieval, identity invariants)
tools/         small zero-dependency build helpers (icon generator)
```

## Status: mechanism proven, effect not yet

This is the part most projects skip, so it is stated up front.

| Claim | Evidence |
|---|---|
| Parsing / identity / dedupe / retrieval / induction pipeline works | 232 automated checks, incl. end-to-end runs in a stub host and against a 14-defect corpus |
| Terminal capture works in a real VS Code host | Verified manually (crash → edit → re-run → trace stored) |
| **It makes you faster** | **Not yet proven.** Two weeks of real usage are required; the protocol and stopping rules were pre-registered *before* collecting data (`docs/07-预注册-两周观察.md`) |

The extension ships with the instrument to settle this: a deterministic control group (a share of
hints is withheld by `hash(signature, day)`), a four-gate evidence ladder, and a report that refuses
to draw conclusions below the sample thresholds. `docs/06-如何看出它真的有用.md` explains how to read it.

## Documentation

Docs are Chinese-first (the project was developed in Chinese).

| File | Answers |
|---|---|
| [`docs/05-项目书.md`](docs/05-项目书.md) | what this is and why it is built this way (start here) |
| [`docs/01-方案评审.md`](docs/01-方案评审.md) | what was wrong in the original proposal, with evidence |
| [`docs/02-可行性验证报告.md`](docs/02-可行性验证报告.md) | why each technical choice was made (including rejected ones) |
| [`docs/03-项目计划书.md`](docs/03-项目计划书.md) | architecture, milestones, evaluation protocol |
| [`docs/04-实施进度.md`](docs/04-实施进度.md) | current state, incident log, what is not verified |
| [`docs/06-如何看出它真的有用.md`](docs/06-如何看出它真的有用.md) | how to tell whether it helps |
| [`docs/07-预注册-两周观察.md`](docs/07-预注册-两周观察.md) | frozen metrics and decision rules |
| [`RELEASING.md`](RELEASING.md) | how to publish a release |

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md). Two rules matter more than style: **no synthetic data in
the real memory DB** (it would corrupt every metric), and **every new layer needs a command that
connects it to the next one** (a layer without a wire is worse than a missing layer).

## License

MIT — see [`LICENSE`](LICENSE).
