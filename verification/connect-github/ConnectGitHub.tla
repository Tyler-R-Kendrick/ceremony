---- MODULE ConnectGitHub ----
(* The GitHub App ceremony of src/kernel/flows/github-app.ts as the person
   connecting meets it. Each variable is a fact of that declaration; each
   action is an operator outcome or something the world does. Ceremony's own
   choice of what to do next is the planner's: look at what holds, do only
   what is missing. *)
CONSTANT Without
(* "nothing" is the flow as declared.  Any other value takes out the one check that
   it names, for the Broken*.cfg files. *)

VARIABLES target, code, app, installation, token, screen, ended

vars == <<target, code, app, installation, token, screen, ended>>

Running == ended = "running"
Idle == Running /\ screen = "none"

Init ==
  /\ target = FALSE /\ code = FALSE /\ app = FALSE
  /\ installation = FALSE /\ token = FALSE
  /\ screen = "none" /\ ended = "running"

(* chooseTarget *)
CeremonyAsksWhichAccount ==
  /\ Idle /\ (~target \/ Without = "account asked once")
  /\ screen' = "account"
  /\ UNCHANGED <<target, code, app, installation, token, ended>>

YouNameTheAccount ==
  /\ Running /\ screen = "account"
  /\ target' = TRUE /\ screen' = "none"
  /\ UNCHANGED <<code, app, installation, token, ended>>

(* registerApp *)
CeremonyAsksYouToCreateTheApp ==
  /\ Idle
  /\ target \/ Without = "app for an account"
  /\ ~app \/ Without = "no page with an app"
  /\ ~code \/ Without = "no page with a code"
  /\ screen' = "create"
  /\ UNCHANGED <<target, code, app, installation, token, ended>>

YouCreateTheAppOnGitHub ==
  /\ Running /\ screen = "create"
  /\ code' = TRUE /\ screen' = "none"
  /\ UNCHANGED <<target, app, installation, token, ended>>

YouCannotCreateAppsHere ==
  /\ Running /\ screen = "create"
  /\ ended' = "no way left to an app" /\ screen' = "none"
  /\ UNCHANGED <<target, code, app, installation, token>>

(* convertManifest *)
CeremonyTradesTheCodeForTheApp ==
  /\ Idle /\ (target \/ Without = "app for an account") /\ code /\ ~app
  /\ app' = TRUE /\ code' = FALSE
  /\ UNCHANGED <<target, installation, token, screen, ended>>

GitHubRejectsTheCode ==
  /\ Idle /\ target /\ code /\ ~app
  /\ code' = FALSE
  /\ UNCHANGED <<target, app, installation, token, screen, ended>>

(* installApp *)
CeremonyAsksYouToInstall ==
  /\ Idle /\ app /\ (~installation \/ Without = "install asked once")
  /\ screen' = "install"
  /\ UNCHANGED <<target, code, app, installation, token, ended>>

YouInstallTheApp ==
  /\ Running /\ screen = "install"
  /\ app \/ Without = "install needs the app"
  /\ installation' = TRUE /\ screen' = "none"
  /\ UNCHANGED <<target, code, app, token, ended>>

GitHubNoLongerKnowsTheApp ==
  /\ Running /\ screen = "install" /\ ~app
  /\ screen' = "none"
  /\ UNCHANGED <<target, code, app, installation, token, ended>>

AnOwnerMustApproveFirst ==
  /\ Running /\ screen = "install" /\ app
  /\ ended' = "waiting for an owner's approval" /\ screen' = "none"
  /\ UNCHANGED <<target, code, app, installation, token>>

(* mintToken *)
CeremonyMintsTheToken ==
  /\ Idle /\ ~token
  /\ IF Without = "token needs an installation" THEN app ELSE installation
  /\ token' = TRUE
  /\ UNCHANGED <<target, code, app, installation, screen, ended>>

CeremonyFinishes ==
  /\ Idle
  /\ IF Without = "goal is the token" THEN installation ELSE token
  /\ ended' = "connected"
  /\ UNCHANGED <<target, code, app, installation, token, screen>>

YouSayNotNow ==
  /\ Running /\ screen # "none"
  /\ ended' = "declined"
  /\ screen' = IF Without = "page closes at the end" THEN screen ELSE "none"
  /\ UNCHANGED <<target, code, app, installation, token>>

(* What the world does while the run is open. *)
TheAppIsDeleted ==
  /\ Running /\ app
  /\ app' = FALSE /\ token' = FALSE
  /\ installation' = (installation /\ Without = "installation goes with the app")
  /\ UNCHANGED <<target, code, screen, ended>>

TheInstallationIsRemoved ==
  /\ Running /\ installation
  /\ installation' = FALSE
  /\ token' = (token /\ Without = "token goes with the installation")
  /\ UNCHANGED <<target, code, app, screen, ended>>

Done == ~Running /\ UNCHANGED vars

Next ==
  \/ CeremonyAsksWhichAccount \/ YouNameTheAccount
  \/ CeremonyAsksYouToCreateTheApp \/ YouCreateTheAppOnGitHub
  \/ YouCannotCreateAppsHere
  \/ CeremonyTradesTheCodeForTheApp \/ GitHubRejectsTheCode
  \/ CeremonyAsksYouToInstall \/ YouInstallTheApp
  \/ GitHubNoLongerKnowsTheApp \/ AnOwnerMustApproveFirst
  \/ CeremonyMintsTheToken \/ CeremonyFinishes \/ YouSayNotNow
  \/ TheAppIsDeleted \/ TheInstallationIsRemoved
  \/ Done

(* The rules. *)
ATokenRestsOnAnInstallation == token => installation
AnInstallationRestsOnTheApp == installation => app
TheAppRestsOnAChosenAccount == app => target
ConnectedMeansATokenIsHeld == ended = "connected" => token
OneQuestionAtATime == screen # "none" => Running
NothingIsAskedTwice ==
  /\ screen = "account" => ~target
  /\ screen = "create" => ~app /\ ~code
  /\ screen = "install" => ~installation
====
