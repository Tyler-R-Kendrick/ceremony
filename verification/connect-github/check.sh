#!/bin/sh
# Check the model of the flow that connects GitHub against what README.md in
# this folder records.  Run from anywhere:
#   verification/connect-github/check.sh
# It runs every config in this folder with the pinned TLC (../tlc.sh), all at
# once, and compares each result with the expected one below.
# Exit 0: every config did what is recorded.  Exit 1: something changed.
set -u
here=$(cd "$(dirname "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT

# config | expected | what it is
#   expected is "holds", or the name of the rule that must break
table='
ConnectGitHub|holds|all six rules on the flow as declared
BrokenTokenWithoutInstallation|ATokenRestsOnAnInstallation|broken variant: the token is asked for with an app alone
BrokenTokenStays|ATokenRestsOnAnInstallation|broken variant: the token stays when the installation is removed
BrokenInstallationStays|AnInstallationRestsOnTheApp|broken variant: the installation stays when the app is deleted
BrokenInstallWithoutApp|AnInstallationRestsOnTheApp|broken variant: an app that is gone is installed
BrokenAppWithoutAccount|TheAppRestsOnAChosenAccount|broken variant: an app is made before an account is chosen
BrokenConnectedWithoutToken|ConnectedMeansATokenIsHeld|broken variant: the run ends connected without a token
BrokenPageStays|OneQuestionAtATime|broken variant: the page stays open after the person said not now
BrokenAccountAskedAgain|NothingIsAskedTwice|broken variant: the account is asked for again
BrokenAppAskedAgain|NothingIsAskedTwice|broken variant: the page for creating the app opens though there is one
BrokenCodeUnused|NothingIsAskedTwice|broken variant: the page for creating the app opens though there is a code
BrokenInstallAskedAgain|NothingIsAskedTwice|broken variant: the installation is asked for again
'

configs=$(printf '%s\n' "$table" | cut -d'|' -f1)
for config in $configs; do
  # TLC unpacks its standard modules into the Java temp folder and removes
  # them when it ends, so runs that share that folder break each other.
  mkdir "$out/$config.tmp"
  JAVA_TOOL_OPTIONS="${JAVA_TOOL_OPTIONS:-} -Djava.io.tmpdir=$out/$config.tmp" \
    "$here/../tlc.sh" connect-github ConnectGitHub "$config" >"$out/$config.out" 2>&1 &
done
wait

status=0
old_ifs=$IFS
IFS='
'
for row in $table; do
  IFS='|' read -r config expected what <<ROW
$row
ROW
  IFS='
'
  log="$out/$config.out"
  if grep -q '^Model checking completed. No error has been found.' "$log"; then
    got=holds
  else
    got=$(sed -n 's/^Error: Invariant \(.*\) is violated\.$/\1/p' "$log" | head -n 1)
    [ -n "$got" ] || got=error
  fi
  if [ "$got" = "$expected" ]; then
    case $expected in
      holds) printf 'ok    %-30s holds: %s\n' "$config" "$what" ;;
      *) printf 'ok    %-30s breaks %s, as recorded: %s\n' "$config" "$expected" "$what" ;;
    esac
  else
    status=1
    printf 'FAIL  %-30s expected %s, got %s: %s\n' "$config" "$expected" "$got" "$what"
    printf '      see it with: verification/tlc.sh connect-github ConnectGitHub %s\n' "$config"
    if [ "$got" = error ]; then
      grep -v '^Picked up' "$log" | tail -n 15 | sed 's/^/      | /'
    fi
  fi
done
IFS=$old_ifs

if [ "$status" -eq 0 ]; then
  echo 'All configs did what README.md records.'
else
  echo 'Something changed. Read .claude/skills/verify-connect-github/SKILL.md before you go on.'
fi
exit "$status"
