import test from "node:test";
import { pipedream, refused, signedIn, vercel } from "./provider-setups.js";

/*
 * The return from a broker's page. The broker sends the browser to the URL
 * the adapter gave it, and all the command layer has to find the hand-off by
 * is the `state` in that URL (`ConnectorCommandService.callback`). Here the
 * deployment gives both adapters the command layer's own callback path to
 * return to. The doubles are written from the brokers' documentation.
 */

test("Pipedream: the return from its page makes the connection active", async (t) => {
  const { double, rig } = await pipedream(t);
  const { connectionRef, handoff } = await rig.connect();
  const token = handoff.private.connectToken!;
  double.completeConnect(token, { app: "slack" });
  await rig.service.callback(
    rig.person,
    new URL(double.connectTokens.get(token)!.success_redirect_uri!),
  );
  await signedIn(rig, connectionRef, handoff.handoffRef);
});

test("Pipedream: the return that reports an error ends the attempt as denied", async (t) => {
  const { double, rig } = await pipedream(t);
  const { connectionRef, handoff } = await rig.connect();
  await rig.service.callback(
    rig.person,
    new URL(
      double.connectTokens.get(handoff.private.connectToken!)!
        .error_redirect_uri!,
    ),
  );
  await refused(rig, connectionRef, handoff.handoffRef, {
    handoff: "denied",
    outcome: "pipedream.connect.error",
  });
});

test("Vercel Connect: the return from its page makes the connection active", async (t) => {
  const { double, rig } = await vercel(t);
  const { connectionRef, handoff } = await rig.connect();
  const { returnUrl } = double.approve(handoff.private["request"]!);
  await rig.service.callback(rig.person, new URL(returnUrl!));
  await signedIn(rig, connectionRef, handoff.handoffRef);
});

test("Vercel Connect: a refusal on its page ends the attempt as denied", async (t) => {
  const { double, rig } = await vercel(t);
  const { connectionRef, handoff } = await rig.connect();
  const sent = double.routed("connect.authorize").at(-1)!.body as {
    returnUrl: string;
  };
  double.deny(handoff.private["request"]!);
  const back = new URL(sent.returnUrl);
  back.searchParams.set("error", "access_denied");
  await rig.service.callback(rig.person, back);
  await refused(rig, connectionRef, handoff.handoffRef, {
    handoff: "denied",
    outcome: "vercel.authorization.denied",
  });
});
