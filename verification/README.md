# Verification of the state machines in the server

The server holds several state machines that nobody wrote down as one. Each
folder here is a TLA+ model of one of them that points at the code line by
line, checked by TLC, with a conformance test where the model takes facts from
the code. Each has a project skill under `.claude/skills/verify-<area>/` that
tells the next agent how to rerun it against a change, how to tell a bug from
a modelling error, and which files it covers.

They were made with the `create-formal-verification-skill` skill from pstack
(ported to Claude Code in `.claude/`, see `.claude/pstack/PORTING.md`), and the
charts with its `statechart` skill.

| Area | What is promised | Run | Result today |
| --- | --- | --- | --- |
| [persistence](persistence/README.md) | A worker whose lease was taken over never commits on its old fence; a stale revision never writes | `verification/persistence/check.sh` | 7 rules hold. No finding open |
| [commands](commands/README.md) | An external effect is never repeated blind, and an interrupted command always ends on record as uncertain | `verification/commands/check.sh` | 10 rules hold. No finding open |
| [ceremony-steps](ceremony-steps/README.md) | The screen changes only by an offered button, a pending provider answer or the deadline; end screens stay | `verification/ceremony-steps/check.sh` | Rules hold. No finding open |
| [github-handoff](github-handoff/README.md) | One conversion per one-time code, nothing recorded after cancel, a token only after a checked installation, no dead end | `verification/github-handoff/check.sh` | 4 parts hold. No dead end open |
| [kernel](kernel/README.md) | The vault follows the journal with several callers on one run; a step is never repeated because a value went missing | `verification/kernel/check.sh` | Rules hold, also for a vault change that lands after its lease; no run waits past its moment with no entry to wake it |
| [connect-github](connect-github/README.md) | The kernel's GitHub flow as the person meets it: each step rests on the one before, no account, no app and no installation is asked for twice | `verification/connect-github/check.sh` | 6 rules hold |
| [kernel-routes](kernel-routes/README.md) | A session has one open run, one code is out at GitHub at a time, and an app that was kept is not lost, whatever the host answers and whichever caller dies | `verification/kernel-routes/check.sh [group]` | Rules hold. No finding open, two limits of what a caller can prevent |
| [kernel-tokens](kernel-tokens/README.md) | A refresh token is sent once and a newer token is not replaced; how a device code ended is told to its run; what a person entered is gone with the run | `verification/kernel-tokens/check.sh [group]` | Rules hold. No finding open, limits where a caller is held up after its last look |

Every `check.sh` compares what TLC finds with what its README records and
fails when anything changes: a rule that held and breaks, or a variant with a
check taken out that no longer breaks its rule. `npm run verify:models` runs
everything in the table. That of the routes takes more than an hour and that of the
tokens more than half of one, so in CI each of their groups has a job of its own.

`verification/tlc.sh <area> <Spec> [Config]` runs one config with TLC 1.7.4,
downloaded once and checked against its hash. It needs Java 11 or later.

## Findings

No finding is open. The READMEs of persistence, commands, ceremony-steps,
github-handoff, kernel-routes and kernel-tokens keep those that were fixed, each with the path that led to it
and the config or test that fails when it comes back.

## Scope

A model covers what its README says and nothing else. Each lists its bounds
and what it leaves out. A pass means the rules hold for the model at those
bounds, and the conformance test is what ties the model to the code.
