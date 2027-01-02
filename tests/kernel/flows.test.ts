import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import fc from "fast-check";
import {
  advance,
  check,
  compose,
  cooperate,
  derive,
  memoryJournal,
  memoryVault,
  type Adapters,
  type Ceremony,
  type Facts,
  type HumanAnswer,
  type JournalEntry,
  type Operators,
  type OutcomeDecl,
  type RunStatus,
  type StandardSchema,
} from "../../src/kernel/index.js";
import { asking, type Access } from "../../src/kernel/flows/access.js";
import { catalog } from "../../src/kernel/flows/catalog.js";
import {
  githubAppAccess,
  githubUserAccess,
} from "../../src/kernel/flows/github-app.js";
import { options } from "./support.js";

/** What a document says about a family, and the declaration has to say too. */
interface Documented {
  readonly goal: readonly string[];
  /**
   * Ways a step can end, as "operator.outcome" and what the ending means. A
   * declaration may have more. Each group names the document it comes from.
   * A family without them has all of its endings in `contracts` below.
   */
  readonly endings?: Readonly<Record<string, string>>;
  /** Steps that must not be repeated blindly after a lost reply. */
  readonly once?: readonly string[];
  /** Facts whose value must never reach an interface, an agent or the journal. */
  readonly secret: readonly string[];
  /** Facts an interface shows, by step. */
  readonly shows?: Readonly<Record<string, readonly string[]>>;
  /** What a step asks a person to type, by step: field name and kind. */
  readonly asks?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Steps that hand the person to the provider's own page. */
  readonly leaves?: readonly string[];
  /** The steps left when some facts already hold. */
  readonly resumes?: readonly {
    readonly holding: readonly string[];
    readonly acts: readonly string[];
  }[];
}

/** Why a flow is not explored under unbounded faults, and how far it is. */
interface Bound {
  readonly faultDepth: number;
  /** States under unbounded faults, measured with KERNEL_UNBOUNDED=1. */
  readonly states: number;
  readonly why: string;
}

interface Row {
  /** Facts the caller brings that no step of this family establishes. */
  readonly holding?: readonly string[];
  /** The steps from nothing but `holding` and what the host configures. */
  readonly fromNothing: readonly string[];
  readonly components: readonly string[];
  /** Set when the family is not explored under unbounded faults. */
  readonly bounded?: Bound;
  readonly documented?: Documented;
}

/** For each family: the steps from nothing, and the interfaces it needs. */
const expected: Readonly<Record<string, Row>> = {
  apiKey: {
    fromNothing: ["collect", "verify"],
    components: ["collect:necessary"],
  },
  httpBasic: {
    fromNothing: ["collect", "verify"],
    components: ["collect:necessary"],
  },
  oauthAuthorizationCode: {
    fromNothing: ["registerClient", "authorize", "exchangeCode"],
    components: ["authorize:necessary"],
  },
  oauthDevice: {
    fromNothing: ["registerClient", "startDevice", "approveOnDevice"],
    components: ["approveOnDevice:necessary"],
  },
  oauthClientCredentials: { fromNothing: ["requestToken"], components: [] },
  oauthTokenExchange: { fromNothing: ["exchange"], components: [] },
  passwordSignIn: {
    fromNothing: ["enterPassword", "submitPassword", "finishSignIn"],
    components: ["enterPassword:necessary", "enterOneTimeCode:contingent"],
  },
  magicLink: {
    fromNothing: ["askAddress", "followLink", "redeemLink"],
    components: ["askAddress:necessary", "followLink:necessary"],
  },
  passkey: {
    fromNothing: ["requestChallenge", "signChallenge", "verifyAssertion"],
    components: ["signChallenge:necessary"],
  },
  federatedSignIn: {
    fromNothing: ["signInAtProvider", "validateAssertion"],
    components: ["signInAtProvider:necessary"],
  },
  mutualTls: { fromNothing: ["handshake"], components: [] },
  openidConnect: {
    fromNothing: [
      "discoverIssuer",
      "registerClient",
      "authenticate",
      "exchangeCode",
      "validateIdToken",
    ],
    components: ["authenticate:necessary"],
    documented: {
      goal: ["session"],
      endings: {
        // OpenID Connect Discovery 1.0, sections 4.2 and 4.3.
        "discoverIssuer.unsupported": "blocked",
        "discoverIssuer.issuerMismatch": "terminal:identity-rejected",
        // OpenID Connect Dynamic Client Registration 1.0; RFC 7591.
        "registerClient.unsupported": "blocked",
        "registerClient.timedOut": "unsure",
        // OpenID Connect Core 1.0, section 3.1.2.6; RFC 6749, section 4.1.2.1.
        "authenticate.declined": "terminal:declined",
        "authenticate.accountSelectionRequired": "retry",
        "authenticate.stateMismatch": "retry",
        "authenticate.clientRejected": "invalidates:client",
        "authenticate.abandoned": "retry",
        // OpenID Connect Core 1.0, section 3.1.3.4; RFC 6749, section 5.2.
        "exchangeCode.codeRejected": "invalidates:authorizationCode",
        "exchangeCode.clientRejected": "invalidates:client",
        "exchangeCode.timedOut": "unsure",
        // OpenID Connect Core 1.0, section 3.1.3.7. A wrong issuer, audience
        // or signature is another party's token: asking again cannot mend it.
        // A nonce, an expiry or an old sign-in belongs to this one token.
        "validateIdToken.issuerMismatch": "terminal:identity-rejected",
        "validateIdToken.audienceMismatch": "terminal:identity-rejected",
        "validateIdToken.signatureInvalid": "terminal:identity-rejected",
        "validateIdToken.nonceMismatch": "invalidates:idToken",
        "validateIdToken.expired": "invalidates:idToken",
        "validateIdToken.signedInTooLongAgo": "invalidates:idToken",
      },
      once: ["registerClient", "exchangeCode"],
      secret: ["authorizationCode", "idToken", "session"],
      leaves: ["authenticate"],
      resumes: [
        {
          holding: ["issuerMetadata", "client"],
          acts: ["authenticate", "exchangeCode", "validateIdToken"],
        },
      ],
    },
  },
  authMdAnonymous: {
    fromNothing: ["registerAgent", "exchangeAssertion"],
    components: [],
    documented: {
      goal: ["anonymousAccess"],
      endings: {
        // auth.md for apps: anonymous start, rate limiting, token endpoint.
        "registerAgent.unsupported": "blocked",
        "registerAgent.rateLimited": "retry",
        "registerAgent.timedOut": "unsure",
        "exchangeAssertion.assertionRejected": "invalidates:identityAssertion",
      },
      once: ["registerAgent"],
      secret: ["claimToken", "identityAssertion", "anonymousAccess"],
      // The assertion is exchanged again to refresh; there is no refresh token.
      resumes: [
        {
          holding: ["claimToken", "identityAssertion"],
          acts: ["exchangeAssertion"],
        },
      ],
    },
  },
  authMdClaim: {
    fromNothing: ["registerAgent", "askEmail", "startClaim", "approveClaim"],
    components: ["askEmail:necessary", "approveClaim:necessary"],
    documented: {
      goal: ["claimedAccess"],
      endings: {
        "registerAgent.unsupported": "blocked",
        "registerAgent.timedOut": "unsure",
        "askEmail.declined": "terminal:declined",
        // auth.md for apps: starting the claim. `invalid_claim_token` and
        // `claim_expired` need a new registration; `claimed_or_in_flight`
        // cannot be mended by one.
        "startClaim.claimExpired": "invalidates:claimToken",
        "startClaim.alreadyClaimed": "terminal:already-claimed",
        // auth.md for apps: the claim grant. When the code runs out the agent
        // starts the claim again; when the registration does, it registers.
        "approveClaim.declined": "terminal:declined",
        "approveClaim.codeExpired": "invalidates:claimAttempt",
        "approveClaim.claimExpired": "invalidates:claimToken",
        "exchangeClaimedAssertion.assertionRejected":
          "invalidates:claimedAssertion",
      },
      once: ["registerAgent"],
      secret: [
        "claimToken",
        "identityAssertion",
        "claimedAssertion",
        "claimedAccess",
      ],
      shows: { approveClaim: ["claimAttempt"] },
      asks: { askEmail: { email: "text" } },
      resumes: [
        {
          holding: ["claimToken", "identityAssertion"],
          acts: ["askEmail", "startClaim", "approveClaim"],
        },
        {
          holding: ["claimedAssertion"],
          acts: ["exchangeClaimedAssertion"],
        },
      ],
    },
  },
  accountRegistration: {
    fromNothing: [
      "enterDetails",
      "createAccount",
      "enterConfirmationCode",
      "confirmAddress",
    ],
    components: ["enterDetails:necessary", "enterConfirmationCode:necessary"],
    documented: {
      goal: ["account"],
      endings: {
        // docs/auth-scenario-doubles.md: the account-registration scenarios.
        "enterDetails.declined": "terminal:declined",
        "createAccount.detailsRejected": "invalidates:details",
        "createAccount.accountExists": "terminal:account-exists",
        "createAccount.humanChallenge": "terminal:human-challenge",
        "createAccount.registrationClosed": "terminal:not-permitted",
        "createAccount.timedOut": "unsure",
        "enterConfirmationCode.declined": "terminal:declined",
        "enterConfirmationCode.resent": "retry",
        "enterConfirmationCode.notDelivered": "blocked",
        "enterConfirmationCode.registrationExpired":
          "invalidates:pendingAccount",
        "confirmAddress.codeRejected": "invalidates:confirmationCode",
        "confirmAddress.registrationExpired": "invalidates:pendingAccount",
      },
      once: ["createAccount"],
      secret: ["details", "confirmationCode"],
      asks: {
        enterDetails: { address: "text", password: "secret" },
        enterConfirmationCode: { code: "text" },
      },
      resumes: [
        {
          holding: ["pendingAccount"],
          acts: ["enterConfirmationCode", "confirmAddress"],
        },
      ],
    },
  },
  totpEnrolment: {
    // An authenticator is added to an account someone is signed in to.
    holding: ["session"],
    fromNothing: ["startEnrolment", "addToAuthenticator", "confirmEnrolment"],
    components: ["addToAuthenticator:necessary"],
    documented: {
      goal: ["secondFactor"],
      endings: {
        "startEnrolment.unsupported": "blocked",
        "startEnrolment.alreadyEnrolled": "terminal:already-enrolled",
        "startEnrolment.sessionExpired": "invalidates:session",
        "startEnrolment.timedOut": "unsure",
        "addToAuthenticator.declined": "terminal:declined",
        "addToAuthenticator.enrolmentExpired": "invalidates:sharedSecret",
        // RFC 6238, section 5.2: a code outside its window, or one already
        // accepted, is refused. RFC 4226, section 7.3: guesses are limited.
        "confirmEnrolment.codeRejected": "invalidates:enrolmentCode",
        "confirmEnrolment.lockedOut": "terminal:locked-out",
        "confirmEnrolment.enrolmentExpired": "invalidates:sharedSecret",
        "confirmEnrolment.sessionExpired": "invalidates:session",
      },
      once: ["startEnrolment"],
      // The shared secret makes every later code. The kernel lets no interface
      // show it, so the host draws the key where only the person can see it.
      secret: ["session", "sharedSecret", "enrolmentCode"],
      asks: { addToAuthenticator: { code: "text" } },
      resumes: [
        {
          holding: ["session", "sharedSecret"],
          acts: ["addToAuthenticator", "confirmEnrolment"],
        },
      ],
    },
  },
  mcpAuthorization: {
    fromNothing: [
      "discoverResource",
      "discoverServer",
      "identifyClient",
      "authorize",
      "exchangeCode",
      "callServer",
    ],
    components: ["authorize:necessary"],
    bounded: {
      faultDepth: 4,
      states: 1_838_568,
      why: "two discoveries, two ways to be a client, refresh and step-up: a quarter of a minute and 1.4 GB for each run of this file",
    },
    documented: {
      goal: ["resourceAccess"],
      endings: {
        // MCP 2026-07-28, authorization server discovery; RFC 9728, section
        // 3.3; RFC 8414, section 3.3.
        "discoverResource.unsupported": "blocked",
        "discoverResource.resourceMismatch": "terminal:resource-rejected",
        "discoverServer.unsupported": "blocked",
        "discoverServer.issuerMismatch": "terminal:identity-rejected",
        // MCP 2026-07-28, security considerations: without S256 PKCE in the
        // metadata a client must refuse to go on.
        "discoverServer.pkceUnsupported": "terminal:pkce-unsupported",
        // MCP 2026-07-28, client registration: a client metadata document
        // first, dynamic registration where the server does not take one.
        "identifyClient.unsupported": "blocked",
        "registerClient.unsupported": "blocked",
        "registerClient.timedOut": "unsure",
        // MCP 2026-07-28, authorization response validation; RFC 9207.
        "authorize.declined": "terminal:declined",
        "authorize.stateMismatch": "retry",
        "authorize.issuerMismatch": "terminal:identity-rejected",
        "authorize.clientRejected": "invalidates:client",
        "authorize.abandoned": "retry",
        // RFC 8707, section 2: `invalid_target`.
        "exchangeCode.resourceRejected": "terminal:resource-rejected",
        "exchangeCode.codeRejected": "invalidates:authorizationCode",
        "exchangeCode.clientRejected": "invalidates:client",
        "exchangeCode.timedOut": "unsure",
        "refresh.refreshRejected": "invalidates:refreshToken",
        "refresh.timedOut": "unsure",
        // MCP 2026-07-28, error handling: 401, and 403 `insufficient_scope`.
        "callServer.tokenRejected": "invalidates:accessToken",
        "callServer.insufficientScope": "invalidates:grant",
      },
      once: ["registerClient", "exchangeCode", "refresh"],
      secret: ["authorizationCode", "accessToken", "refreshToken"],
      leaves: ["authorize"],
      resumes: [
        {
          // Registered beforehand.
          holding: ["resourceMetadata", "serverMetadata", "client"],
          acts: ["authorize", "exchangeCode", "callServer"],
        },
        {
          holding: [
            "resourceMetadata",
            "serverMetadata",
            "client",
            "grant",
            "refreshToken",
          ],
          acts: ["refresh", "callServer"],
        },
      ],
    },
  },
  requestSigning: {
    fromNothing: ["signRequest", "sendSigned"],
    components: [],
    documented: {
      goal: ["signedAccess"],
      endings: {
        // RFC 9421, sections 3.1 and 2.5: a covered component that is not in
        // the message makes the signature base impossible to build.
        "signRequest.componentMissing": "terminal:unsignable",
        "signRequest.keyUnusable": "invalidates:signingKey",
        // RFC 9421, section 3.2 (key and time checks), section 5
        // (Accept-Signature) and section 7.2.2 (replay).
        "sendSigned.signatureExpired": "invalidates:signature",
        "sendSigned.signatureReplayed": "invalidates:signature",
        "sendSigned.differentSignatureRequested": "invalidates:signature",
        "sendSigned.keyRejected": "invalidates:signingKey",
      },
      once: [],
      secret: ["signingKey", "signature"],
    },
  },
  webBotAuth: {
    fromNothing: ["publishDirectory", "signAsAgent", "presentSignature"],
    components: [],
    documented: {
      goal: ["recognised"],
      endings: {
        // draft-meunier-webbotauth-httpsig-protocol-02, sections 5.3, 5.4 and
        // 6.10. A directory that lacks the key is evidence; one that cannot be
        // reached is not, so it is only a reason to try again.
        "publishDirectory.keyUnusable": "invalidates:signingKey",
        "signAsAgent.keyUnusable": "invalidates:signingKey",
        "presentSignature.signatureExpired": "invalidates:agentSignature",
        "presentSignature.signatureReplayed": "invalidates:agentSignature",
        "presentSignature.keyNotInDirectory": "invalidates:directory",
        "presentSignature.directoryUnreachable": "retry",
        "presentSignature.malformed": "terminal:signature-malformed",
        "presentSignature.notAllowed": "terminal:not-permitted",
      },
      once: [],
      secret: ["signingKey", "agentSignature"],
      resumes: [
        {
          holding: ["signingKey", "directory"],
          acts: ["signAsAgent", "presentSignature"],
        },
      ],
    },
  },
  publicAccess: {
    fromNothing: ["confirmPublic", "readPublicly"],
    components: ["confirmPublic:necessary"],
    documented: {
      goal: ["publicAccess"],
      endings: {
        // docs/auth-catalog.md: the resource later requires authorization.
        "confirmPublic.declined": "terminal:declined",
        "readPublicly.authorizationRequired": "terminal:authorization-required",
      },
      once: [],
      secret: [],
    },
  },
  jwtAssertion: {
    fromNothing: ["signAssertion", "exchangeAssertion"],
    components: [],
    documented: {
      goal: ["accessToken"],
      secret: ["signingKey", "assertion", "accessToken"],
      resumes: [{ holding: ["assertion"], acts: ["exchangeAssertion"] }],
    },
  },
  accountChoice: {
    fromNothing: [
      "registerClient",
      "startDevice",
      "approveOnDevice",
      "bindOnlyTarget",
    ],
    components: ["approveOnDevice:necessary", "chooseTarget:contingent"],
    documented: {
      // docs/auth-catalog.md: one choice binds, or the person picks.
      goal: ["boundAccess"],
      secret: ["signIn"],
      shows: { approveOnDevice: ["deviceGrant"] },
      asks: { chooseTarget: { target: "text" } },
      resumes: [
        { holding: ["signIn"], acts: ["bindOnlyTarget"] },
        {
          holding: ["client"],
          acts: ["startDevice", "approveOnDevice", "bindOnlyTarget"],
        },
      ],
    },
  },
  authMdServiceAuth: {
    fromNothing: ["askEmail", "requestAccess", "approveAccess"],
    components: ["askEmail:necessary", "approveAccess:necessary"],
    documented: {
      goal: ["claimedAccess"],
      secret: ["claimToken", "claimedAssertion", "claimedAccess"],
      shows: { approveAccess: ["accessAttempt"] },
      asks: { askEmail: { email: "text" } },
      resumes: [
        {
          holding: ["email", "claimToken", "accessAttempt"],
          acts: ["approveAccess"],
        },
        { holding: ["claimedAssertion"], acts: ["exchangeClaimedAssertion"] },
      ],
    },
  },
  authMdIdentityAssertion: {
    fromNothing: [
      "confirmIdentity",
      "obtainAssertion",
      "registerIdentity",
      "exchangeClaimedAssertion",
    ],
    components: ["confirmIdentity:necessary", "approveLink:necessary"],
    documented: {
      goal: ["claimedAccess"],
      secret: [
        "agentAssertion",
        "claimToken",
        "claimedAssertion",
        "claimedAccess",
      ],
      shows: { approveLink: ["linkAttempt"] },
      resumes: [
        {
          holding: ["agentAssertion"],
          acts: ["registerIdentity", "exchangeClaimedAssertion"],
        },
        { holding: ["claimedAssertion"], acts: ["exchangeClaimedAssertion"] },
      ],
    },
  },
  accountRegistrationByLink: {
    fromNothing: [
      "enterDetails",
      "createAccount",
      "followConfirmationLink",
      "readAccount",
    ],
    components: ["enterDetails:necessary", "followConfirmationLink:necessary"],
    documented: {
      goal: ["account"],
      secret: ["details"],
      asks: { enterDetails: { address: "text", password: "secret" } },
      resumes: [
        {
          holding: ["pendingAccount"],
          acts: ["followConfirmationLink", "readAccount"],
        },
      ],
    },
  },
  accountRegistrationUnconfirmed: {
    fromNothing: ["enterDetails", "createAccount"],
    components: ["enterDetails:necessary"],
    documented: {
      goal: ["account"],
      secret: ["details"],
      asks: { enterDetails: { address: "text", password: "secret" } },
    },
  },
};

const declared = catalog as unknown as Readonly<
  Record<string, Ceremony | undefined>
>;

function flow(name: string): Ceremony {
  const ceremony = declared[name];
  assert.ok(ceremony, `the catalog declares no flow "${name}"`);
  return ceremony;
}

const configured = (ceremony: Ceremony): string[] =>
  Object.entries(ceremony.facts)
    .filter(([, fact]) => fact.given)
    .map(([name]) => name);

const meaning = ({ effect }: OutcomeDecl): string =>
  effect.kind === "invalidates"
    ? `invalidates:${effect.facts.join(",")}`
    : effect.kind === "terminal"
      ? `terminal:${effect.reason}`
      : effect.kind;

test("every flow the catalog declares has a row here", () => {
  assert.deepEqual(
    Object.keys(catalog).filter((name) => !(name in expected)),
    [],
  );
});

for (const [name, row] of Object.entries(expected)) {
  test(`${name}: every property holds against every allowed environment`, () => {
    const result = check(flow(name), {
      invalidations: 1,
      ...(row.bounded ? { faultDepth: row.bounded.faultDepth } : {}),
    });
    assert.equal(result.complete, true);
    assert.equal(result.bounds.faultDepth, row.bounded?.faultDepth ?? null);
    assert.deepEqual(result.violations, []);
    assert.deepEqual(result.operatorsUnused, []);
    assert.deepEqual(result.outcomesUnseen, []);
  });

  test(`${name}: the steps and the interfaces are the ones derived`, () => {
    const ceremony = flow(name);
    const derived = derive(
      ceremony,
      row.bounded ? { faultDepth: row.bounded.faultDepth } : {},
    );
    // "Nothing" still includes what the host configures.
    const run = cooperate(ceremony, [
      ...configured(ceremony),
      ...(row.holding ?? []),
    ]);
    assert.equal(run.status, "success");
    assert.deepEqual(
      {
        fromNothing: run.acts,
        components: derived.components.map(
          (component) => `${component.operator}:${component.need}`,
        ),
      },
      { fromNothing: row.fromNothing, components: row.components },
    );
  });

  const documented = row.documented;
  if (documented === undefined) continue;

  test(`${name}: every ending its document describes is declared and means the same`, () => {
    const ceremony = flow(name);
    assert.deepEqual(ceremony.goal, documented.goal);
    assert.deepEqual(
      Object.fromEntries(
        Object.keys(documented.endings ?? {}).map((ending) => {
          const [step, outcome] = ending.split(".") as [string, string];
          const found = ceremony.operators[step]?.outcomes[outcome];
          return [ending, found ? meaning(found) : "not declared"];
        }),
      ),
      documented.endings ?? {},
    );
    assert.deepEqual(
      (documented.once ?? []).filter(
        (step) => ceremony.operators[step]?.idempotent !== false,
      ),
      [],
      "steps a second run of which is not the same as one",
    );
    // Any call to a provider can go unanswered or be slowed down. Signing
    // happens where the key is and calls nobody.
    for (const [step, { actor, outcomes }] of Object.entries(
      ceremony.operators,
    )) {
      if (actor !== "machine" || /^sign/.test(step)) continue;
      const kinds = Object.values(outcomes).map(({ effect }) => effect.kind);
      assert.ok(kinds.includes("retry"), `${step} never asks to try again`);
    }
  });

  test(`${name}: what is secret stays secret, and each interface asks and shows what the step needs`, () => {
    const ceremony = flow(name);
    assert.deepEqual(
      documented.secret.filter((fact) => ceremony.facts[fact]?.secret !== true),
      [],
    );
    const steps = Object.entries(ceremony.operators).flatMap(
      ([step, { interface: spec }]) => (spec ? [[step, spec] as const] : []),
    );
    assert.deepEqual(
      Object.fromEntries(
        steps.flatMap(([step, spec]) =>
          spec.shows?.length ? [[step, spec.shows]] : [],
        ),
      ),
      documented.shows ?? {},
    );
    assert.deepEqual(
      Object.fromEntries(
        steps.flatMap(([step, spec]) =>
          spec.fields?.length
            ? [
                [
                  step,
                  Object.fromEntries(
                    spec.fields.map((field) => [field.name, field.kind]),
                  ),
                ],
              ]
            : [],
        ),
      ),
      documented.asks ?? {},
    );
    assert.deepEqual(
      steps
        .filter(([, spec]) => spec.actions.some((action) => action.leavesPage))
        .map(([step]) => step),
      documented.leaves ?? [],
    );
  });

  test(`${name}: every fact refuses an empty value`, async () => {
    for (const [fact, { value }] of Object.entries(flow(name).facts)) {
      const schema = value.schema as StandardSchema | undefined;
      assert.ok(schema, `${fact} has no validator`);
      for (const empty of [undefined, null, "", {}, []]) {
        const result = await schema["~standard"].validate(empty);
        assert.ok(
          result.issues?.length,
          `${fact} accepts ${JSON.stringify(empty)}`,
        );
      }
    }
  });

  for (const { holding, acts } of documented.resumes ?? []) {
    test(`${name}: holding ${holding.join(", ")}, only the rest runs`, () => {
      const run = cooperate(flow(name), [...holding]);
      assert.equal(run.status, "success");
      assert.deepEqual(run.acts, acts);
    });
  }
}

test("a token with too little scope is answered with new consent, never with a refresh", () => {
  // Losing the consent loses both tokens with it: a refreshed token has at
  // most the scope the person already approved (RFC 6749, section 6).
  const { facts } = flow("mcpAuthorization");
  assert.ok(facts.accessToken?.requires.includes("grant"));
  assert.ok(facts.refreshToken?.requires.includes("grant"));
});

test("public access claims no identity and holds no credential", () => {
  const { facts } = flow("publicAccess");
  assert.deepEqual(
    Object.keys(facts).filter(
      (fact) =>
        facts[fact]?.secret ||
        ["session", "accessToken", "credential", "account"].includes(fact),
    ),
    [],
  );
});

const signInAndEnrol = (): Ceremony =>
  compose(
    { id: "sign-in-and-enrol", title: "Enrol", goal: ["secondFactor"] },
    flow("passwordSignIn"),
    flow("totpEnrolment"),
  ) as unknown as Ceremony;

const signInAndEnrolBound: Bound = {
  faultDepth: 4,
  states: 2_895_777,
  why: "every way the sign-in can end is met at every point of the enrolment: half a minute and 2 GB for each run of this file",
};

test("signing in and adding an authenticator compose by the session they share", () => {
  const both = signInAndEnrol();
  assert.deepEqual(both.warnings, []);
  assert.deepEqual(cooperate(both, []).acts, [
    "enterPassword",
    "submitPassword",
    "finishSignIn",
    "startEnrolment",
    "addToAuthenticator",
    "confirmEnrolment",
  ]);
  const result = check(both, {
    invalidations: 1,
    faultDepth: signInAndEnrolBound.faultDepth,
  });
  assert.equal(result.complete, true);
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.outcomesUnseen, []);
});

test("refreshing is preferred to asking the person again, and a refused refresh falls back to consent", () => {
  const ceremony = catalog.oauthAuthorizationCode as unknown as Ceremony;
  const withRefresh = cooperate(ceremony, ["client", "refreshToken"]);
  assert.deepEqual(withRefresh.acts, ["refresh"]);

  const result = check(ceremony, {
    invalidations: 1,
    worlds: [["client", "refreshToken"]],
  });
  assert.deepEqual(result.violations, []);
  assert.ok(result.endings.some((ending) => ending.key === "success"));
  assert.ok(result.operatorsUsed.includes("authorize"));
});

const githubUserBound: Bound = {
  faultDepth: 3,
  states: 6_558_374,
  why: "two removals, three ways to a token and an app that can be made or adopted: a minute and 4 GB for each run of this file",
};

test("GitHub user access holds for every combination of up to three faults", () => {
  const result = check(githubUserAccess as unknown as Ceremony, {
    invalidations: 2,
    faultDepth: githubUserBound.faultDepth,
  });
  assert.equal(result.complete, true);
  assert.equal(result.bounds.faultDepth, 3);
  assert.deepEqual(result.violations, []);
  assert.deepEqual(
    derive(githubUserAccess as unknown as Ceremony, {
      faultDepth: 2,
    }).components.map((component) => `${component.operator}:${component.need}`),
    [
      "chooseTarget:necessary",
      "registerApp:necessary",
      "authorizeUser:necessary",
      "authorizeUserByDevice:contingent",
    ],
  );
});

const passkeyOrPassword = (): Ceremony =>
  compose(
    { id: "passkey-or-password", title: "Sign in", goal: ["session"] },
    catalog.passkey,
    catalog.passwordSignIn,
  ) as unknown as Ceremony;

const passkeyOrPasswordBound: Bound = {
  faultDepth: 3,
  states: 3_941_842,
  why: "either way in can fail at any point of the other: three quarters of a minute and gigabytes for each run of this file",
};

test("two ways to a session compose into a fallback, and the composite still holds", () => {
  const either = passkeyOrPassword();

  const run = cooperate(either, []);
  assert.deepEqual(run.acts, [
    "requestChallenge",
    "signChallenge",
    "verifyAssertion",
  ]);

  const result = check(either, {
    invalidations: 1,
    faultDepth: passkeyOrPasswordBound.faultDepth,
  });
  assert.equal(result.complete, true);
  assert.deepEqual(result.violations, []);
  const fallback = result.endings.find((ending) => ending.key === "success");
  assert.ok(fallback);
  assert.ok(result.operatorsUsed.includes("enterPassword"));
  assert.deepEqual(
    derive(either, { faultDepth: 2 }).components.map(
      (component) => `${component.operator}:${component.need}`,
    ),
    [
      "signChallenge:necessary",
      "enterPassword:contingent",
      "enterOneTimeCode:contingent",
    ],
  );
});

test("parts that disagree about a shared fact do not compose", () => {
  assert.throws(
    () =>
      compose(
        { id: "clash", title: "clash", goal: ["accessToken"] },
        catalog.oauthClientCredentials,
        {
          ...catalog.oauthTokenExchange,
          facts: {
            ...catalog.oauthTokenExchange.facts,
            accessToken: {
              ...catalog.oauthTokenExchange.facts.accessToken,
              secret: false,
            },
          },
        },
      ),
    /declare it differently/,
  );
});

/*
 * What every flow promises, written from its documents and not from its
 * declaration. `differences` compares the two, so a declared outcome, a spent
 * input, a fact that can be lost or a step that must not be repeated cannot
 * leave a declaration, or join it, without a line here changing too.
 */

type Ends = Readonly<Record<string, string>>;

interface Contract {
  /** Facts nothing outside the run can take away, and why. All others can go. */
  readonly lasting?: Readonly<Record<string, string>>;
  /** Single-use inputs, by the step that spends them. */
  readonly spends?: Readonly<Record<string, readonly string[]>>;
  /** Steps whose effect happens again when the call is repeated. */
  readonly once?: readonly string[];
  /** Every way each step can end, and what the ending means. */
  readonly ends: Readonly<Record<string, Ends>>;
}

const network = { rateLimited: "retry", unavailable: "retry" } as const;
const lostReply = { timedOut: "unsure" } as const;
const declined = { declined: "terminal:declined" } as const;
const requestRejected = {
  requestRejected: "terminal:request-rejected",
} as const;
const clientRejected = { clientRejected: "invalidates:client" } as const;
const unanswered = { unanswered: "retry" } as const;

const register: Ends = {
  registered: "established",
  unsupported: "blocked",
  registrationRejected: "blocked",
  ...network,
  ...lostReply,
};

const refreshTokens: Ends = {
  refreshed: "established",
  refreshRejected: "invalidates:refreshToken",
  ...clientRejected,
  ...requestRejected,
  ...network,
  ...lostReply,
};

const startDevice: Ends = {
  started: "established",
  unsupported: "blocked",
  ...clientRejected,
  ...requestRejected,
  ...network,
};

const approveOnDevice: Ends = {
  approved: "established",
  ...declined,
  expired: "invalidates:deviceGrant",
  ...clientRejected,
  ...requestRejected,
  ...unanswered,
};

/** Every way a provider refuses to make an account. */
const createAccount: Ends = {
  created: "established",
  detailsRejected: "invalidates:details",
  accountExists: "terminal:account-exists",
  humanChallenge: "terminal:human-challenge",
  registrationClosed: "terminal:not-permitted",
  consentRequired: "terminal:consent-required",
  choiceRequired: "terminal:choice-required",
  ...network,
  ...lostReply,
};

const suppliedCredential: Contract = {
  spends: { verify: ["entered"] },
  ends: {
    collect: { entered: "established", ...declined },
    verify: {
      accepted: "established",
      rejected: "invalidates:entered",
      notAllowed: "terminal:not-permitted",
      ...network,
    },
  },
};

const registerAgent: Ends = {
  registered: "established",
  unsupported: "blocked",
  ...network,
  ...lostReply,
};

const exchangeClaimedAssertion: Ends = {
  issued: "established",
  assertionRejected: "invalidates:claimedAssertion",
  ...network,
};

/** Every way a service refuses an assertion another agent issuer signed. */
const identityRefusals: Ends = {
  unsupported: "blocked",
  issuerUntrusted: "terminal:issuer-untrusted",
  proofInvalid: "terminal:identity-rejected",
  assertionRejected: "invalidates:agentAssertion",
  contactUnverified: "terminal:contact-unverified",
  loginRequired: "terminal:reauthentication-required",
  ...network,
};

const chosenTarget: Ends = {
  bound: "established",
  sessionEnded: "invalidates:signIn",
  differentUser: "terminal:identity-rejected",
  ...network,
};

const said = "the person said it, and it stays said for the run";
const published = "what a server publishes about itself is read once and kept";

const githubAppEnds: Readonly<Record<string, Ends>> = {
  chooseTarget: { chosen: "established", ...declined },
  adoptConfiguredApp: {
    adopted: "established",
    mismatch: "blocked",
    ...network,
  },
  registerApp: {
    created: "established",
    ...declined,
    notPermitted: "blocked",
    abandoned: "unsure",
  },
  convertManifest: {
    converted: "established",
    codeRejected: "invalidates:manifestCode",
    wrongOwner: "terminal:wrong-owner",
    ...network,
    ...lostReply,
  },
};

const githubLasting = {
  target: said,
  appConfig: "the host's configuration does not change during a run",
};

const contracts: Readonly<Record<string, Contract>> = {
  apiKey: suppliedCredential,
  httpBasic: suppliedCredential,
  oauthAuthorizationCode: {
    spends: { exchangeCode: ["authorizationCode"] },
    once: ["registerClient", "refresh", "exchangeCode"],
    ends: {
      registerClient: register,
      refresh: refreshTokens,
      authorize: {
        approved: "established",
        ...declined,
        stateMismatch: "retry",
        ...clientRejected,
        ...requestRejected,
        abandoned: "retry",
        unavailable: "retry",
      },
      exchangeCode: {
        exchanged: "established",
        codeRejected: "invalidates:authorizationCode",
        ...clientRejected,
        ...requestRejected,
        ...network,
        ...lostReply,
      },
    },
  },
  oauthDevice: {
    once: ["registerClient", "refresh"],
    ends: {
      registerClient: register,
      refresh: refreshTokens,
      startDevice,
      approveOnDevice,
    },
  },
  oauthClientCredentials: {
    ends: {
      requestToken: {
        issued: "established",
        clientRejected: "invalidates:clientSecret",
        ...requestRejected,
        ...network,
      },
    },
  },
  oauthTokenExchange: {
    ends: {
      exchange: {
        exchanged: "established",
        subjectRejected: "invalidates:subjectToken",
        clientRejected: "terminal:client-rejected",
        notAllowed: "terminal:not-permitted",
        ...requestRejected,
        ...network,
      },
    },
  },
  jwtAssertion: {
    spends: { exchangeAssertion: ["assertion"] },
    ends: {
      signAssertion: {
        signed: "established",
        keyUnusable: "invalidates:signingKey",
      },
      exchangeAssertion: {
        issued: "established",
        assertionRejected: "invalidates:assertion",
        keyRejected: "invalidates:signingKey",
        clientRejected: "terminal:client-rejected",
        notAllowed: "terminal:not-permitted",
        ...requestRejected,
        ...network,
      },
    },
  },
  passwordSignIn: {
    spends: {
      submitPassword: ["password"],
      verifyOneTimeCode: ["oneTimeCode"],
    },
    ends: {
      enterPassword: { entered: "established", ...declined },
      submitPassword: {
        accepted: "established",
        rejected: "invalidates:password",
        lockedOut: "terminal:locked-out",
        humanChallenge: "terminal:human-challenge",
        passkeyRequired: "blocked",
        ...network,
      },
      finishSignIn: {
        signedIn: "established",
        secondFactorRequired: "blocked",
        attemptExpired: "invalidates:primary",
        ...network,
      },
      enterOneTimeCode: {
        entered: "established",
        ...declined,
        attemptExpired: "invalidates:primary",
        ...unanswered,
      },
      verifyOneTimeCode: {
        signedIn: "established",
        codeRejected: "invalidates:oneTimeCode",
        attemptExpired: "invalidates:primary",
        lockedOut: "terminal:locked-out",
        ...network,
      },
    },
  },
  magicLink: {
    lasting: { address: said },
    spends: { redeemLink: ["linkToken"] },
    once: ["redeemLink"],
    ends: {
      askAddress: { entered: "established", ...declined },
      followLink: {
        opened: "established",
        ...declined,
        notDelivered: "blocked",
        resendLimited: "blocked",
        expired: "retry",
        ...unanswered,
      },
      redeemLink: {
        signedIn: "established",
        tokenRejected: "invalidates:linkToken",
        ...network,
        ...lostReply,
      },
    },
  },
  passkey: {
    spends: { verifyAssertion: ["assertion"] },
    ends: {
      requestChallenge: {
        issued: "established",
        unsupported: "blocked",
        ...network,
      },
      signChallenge: {
        signed: "established",
        ...declined,
        noAuthenticator: "blocked",
        originRejected: "terminal:origin-rejected",
        challengeExpired: "invalidates:challenge",
        ...unanswered,
      },
      verifyAssertion: {
        signedIn: "established",
        assertionRejected: "invalidates:assertion",
        challengeExpired: "invalidates:challenge",
        ...network,
      },
    },
  },
  federatedSignIn: {
    lasting: {
      trust: "the host's configuration does not change during a run",
    },
    spends: { validateAssertion: ["assertion"] },
    once: ["validateAssertion"],
    ends: {
      signInAtProvider: {
        returned: "established",
        ...declined,
        notAssigned: "terminal:not-permitted",
        authenticationFailed: "retry",
        ...requestRejected,
        abandoned: "retry",
        unavailable: "retry",
      },
      validateAssertion: {
        valid: "established",
        replayedOrExpired: "invalidates:assertion",
        untrusted: "terminal:identity-rejected",
        audienceMismatch: "terminal:identity-rejected",
        ...network,
        ...lostReply,
      },
    },
  },
  mutualTls: {
    ends: {
      handshake: {
        accepted: "established",
        certificateRejected: "invalidates:certificate",
        serverUntrusted: "terminal:identity-rejected",
        notAllowed: "terminal:not-permitted",
        ...network,
      },
    },
  },
  openidConnect: {
    lasting: { issuerMetadata: published },
    spends: {
      exchangeCode: ["authorizationCode"],
      validateIdToken: ["idToken"],
    },
    once: ["registerClient", "exchangeCode"],
    ends: {
      discoverIssuer: {
        discovered: "established",
        unsupported: "blocked",
        issuerMismatch: "terminal:identity-rejected",
        ...network,
      },
      registerClient: register,
      authenticate: {
        returned: "established",
        ...declined,
        accountSelectionRequired: "retry",
        interactionRequired: "retry",
        stateMismatch: "retry",
        issuerMismatch: "terminal:identity-rejected",
        ...clientRejected,
        ...requestRejected,
        abandoned: "retry",
        unavailable: "retry",
      },
      exchangeCode: {
        exchanged: "established",
        codeRejected: "invalidates:authorizationCode",
        ...clientRejected,
        ...requestRejected,
        ...network,
        ...lostReply,
      },
      validateIdToken: {
        valid: "established",
        issuerMismatch: "terminal:identity-rejected",
        audienceMismatch: "terminal:identity-rejected",
        signatureInvalid: "terminal:identity-rejected",
        nonceMismatch: "invalidates:idToken",
        expired: "invalidates:idToken",
        signedInTooLongAgo: "invalidates:idToken",
        signInTooWeak: "invalidates:idToken",
        ...network,
      },
    },
  },
  accountChoice: {
    spends: { bindChosenTarget: ["targetChoice"] },
    once: ["registerClient"],
    ends: {
      registerClient: register,
      startDevice,
      approveOnDevice,
      // One permitted target binds; more than one needs the person.
      bindOnlyTarget: {
        ...chosenTarget,
        choiceRequired: "blocked",
        nothingPermitted: "terminal:not-permitted",
      },
      chooseTarget: {
        chosen: "established",
        ...declined,
        sessionEnded: "invalidates:signIn",
        ...unanswered,
      },
      bindChosenTarget: {
        ...chosenTarget,
        choiceRefused: "invalidates:targetChoice",
      },
    },
  },
  authMdAnonymous: {
    once: ["registerAgent"],
    ends: {
      registerAgent,
      exchangeAssertion: {
        issued: "established",
        assertionRejected: "invalidates:identityAssertion",
        ...network,
      },
    },
  },
  authMdClaim: {
    lasting: { email: said },
    once: ["registerAgent"],
    ends: {
      registerAgent,
      askEmail: { entered: "established", ...declined },
      startClaim: {
        started: "established",
        claimExpired: "invalidates:claimToken",
        alreadyClaimed: "terminal:already-claimed",
        ...network,
      },
      approveClaim: {
        approved: "established",
        ...declined,
        codeExpired: "invalidates:claimAttempt",
        claimExpired: "invalidates:claimToken",
        ...unanswered,
      },
      exchangeClaimedAssertion,
    },
  },
  authMdServiceAuth: {
    // The address can be lost: one the service refuses is asked for again.
    once: ["requestAccess"],
    ends: {
      askEmail: { entered: "established", ...declined },
      requestAccess: {
        requested: "established",
        unsupported: "blocked",
        emailRejected: "invalidates:email",
        ...network,
        ...lostReply,
      },
      approveAccess: {
        approved: "established",
        ...declined,
        identityMismatch: "terminal:identity-rejected",
        codeExpired: "invalidates:accessAttempt",
        claimExpired: "invalidates:claimToken",
        ...unanswered,
      },
      exchangeClaimedAssertion,
    },
  },
  authMdIdentityAssertion: {
    lasting: { identityConsent: said },
    ends: {
      confirmIdentity: { confirmed: "established", ...declined },
      obtainAssertion: {
        issued: "established",
        unsupported: "blocked",
        notAllowed: "terminal:not-permitted",
        ...network,
      },
      registerIdentity: {
        registered: "established",
        interactionRequired: "blocked",
        ...identityRefusals,
      },
      // The same request, for a service that answers with a code to approve.
      startLink: { started: "established", ...identityRefusals },
      approveLink: {
        approved: "established",
        ...declined,
        codeExpired: "invalidates:linkAttempt",
        claimExpired: "invalidates:claimToken",
        ...unanswered,
      },
      exchangeClaimedAssertion,
    },
  },
  accountRegistration: {
    spends: {
      createAccount: ["details"],
      confirmAddress: ["confirmationCode"],
    },
    once: ["createAccount"],
    ends: {
      enterDetails: { entered: "established", ...declined },
      createAccount,
      enterConfirmationCode: {
        entered: "established",
        ...declined,
        resent: "retry",
        resendLimited: "blocked",
        notDelivered: "blocked",
        registrationExpired: "invalidates:pendingAccount",
        ...unanswered,
      },
      confirmAddress: {
        confirmed: "established",
        codeRejected: "invalidates:confirmationCode",
        registrationExpired: "invalidates:pendingAccount",
        ...network,
      },
    },
  },
  accountRegistrationByLink: {
    spends: {
      createAccount: ["details"],
      readAccount: ["linkFollowed"],
    },
    once: ["createAccount"],
    ends: {
      enterDetails: { entered: "established", ...declined },
      createAccount,
      followConfirmationLink: {
        followed: "established",
        ...declined,
        resent: "retry",
        resendLimited: "blocked",
        notDelivered: "blocked",
        registrationExpired: "invalidates:pendingAccount",
        ...unanswered,
      },
      // A person who says they opened the link has not confirmed the account:
      // the provider says whether it is confirmed.
      readAccount: {
        confirmed: "established",
        notConfirmed: "invalidates:linkFollowed",
        registrationExpired: "invalidates:pendingAccount",
        ...network,
      },
    },
  },
  accountRegistrationUnconfirmed: {
    spends: { createAccount: ["details"] },
    once: ["createAccount"],
    ends: {
      enterDetails: { entered: "established", ...declined },
      createAccount,
    },
  },
  totpEnrolment: {
    spends: { confirmEnrolment: ["enrolmentCode"] },
    once: ["startEnrolment", "confirmEnrolment"],
    ends: {
      startEnrolment: {
        started: "established",
        unsupported: "blocked",
        alreadyEnrolled: "terminal:already-enrolled",
        sessionExpired: "invalidates:session",
        ...network,
        ...lostReply,
      },
      addToAuthenticator: {
        entered: "established",
        ...declined,
        enrolmentExpired: "invalidates:sharedSecret",
        ...unanswered,
      },
      confirmEnrolment: {
        active: "established",
        codeRejected: "invalidates:enrolmentCode",
        lockedOut: "terminal:locked-out",
        enrolmentExpired: "invalidates:sharedSecret",
        sessionExpired: "invalidates:session",
        ...network,
        ...lostReply,
      },
    },
  },
  mcpAuthorization: {
    lasting: { resourceMetadata: published, serverMetadata: published },
    spends: { exchangeCode: ["authorizationCode"] },
    once: ["registerClient", "exchangeCode", "refresh"],
    ends: {
      discoverResource: {
        discovered: "established",
        unsupported: "blocked",
        resourceMismatch: "terminal:resource-rejected",
        ...network,
      },
      discoverServer: {
        discovered: "established",
        unsupported: "blocked",
        issuerMismatch: "terminal:identity-rejected",
        pkceUnsupported: "terminal:pkce-unsupported",
        ...network,
      },
      identifyClient: {
        identified: "established",
        unsupported: "blocked",
        ...network,
      },
      registerClient: register,
      authorize: {
        approved: "established",
        ...declined,
        stateMismatch: "retry",
        issuerMismatch: "terminal:identity-rejected",
        ...clientRejected,
        resourceRejected: "terminal:resource-rejected",
        ...requestRejected,
        abandoned: "retry",
        unavailable: "retry",
      },
      exchangeCode: {
        exchanged: "established",
        codeRejected: "invalidates:authorizationCode",
        ...clientRejected,
        resourceRejected: "terminal:resource-rejected",
        ...requestRejected,
        ...network,
        ...lostReply,
      },
      refresh: {
        ...refreshTokens,
        resourceRejected: "terminal:resource-rejected",
      },
      callServer: {
        answered: "established",
        tokenRejected: "invalidates:accessToken",
        insufficientScope: "invalidates:grant",
        notAllowed: "terminal:not-permitted",
        ...network,
      },
    },
  },
  requestSigning: {
    spends: { sendSigned: ["signature"] },
    ends: {
      signRequest: {
        signed: "established",
        componentMissing: "terminal:unsignable",
        keyUnusable: "invalidates:signingKey",
      },
      sendSigned: {
        accepted: "established",
        signatureExpired: "invalidates:signature",
        signatureReplayed: "invalidates:signature",
        differentSignatureRequested: "invalidates:signature",
        keyRejected: "invalidates:signingKey",
        signatureInvalid: "terminal:signature-rejected",
        notAllowed: "terminal:not-permitted",
        ...network,
      },
    },
  },
  webBotAuth: {
    spends: { presentSignature: ["agentSignature"] },
    ends: {
      publishDirectory: {
        published: "established",
        keyUnusable: "invalidates:signingKey",
        ...network,
      },
      signAsAgent: {
        signed: "established",
        keyUnusable: "invalidates:signingKey",
      },
      presentSignature: {
        recognised: "established",
        signatureExpired: "invalidates:agentSignature",
        signatureReplayed: "invalidates:agentSignature",
        differentSignatureRequested: "invalidates:agentSignature",
        keyNotInDirectory: "invalidates:directory",
        directoryUnreachable: "retry",
        malformed: "terminal:signature-malformed",
        notAllowed: "terminal:not-permitted",
        ...network,
      },
    },
  },
  publicAccess: {
    lasting: { choice: said },
    ends: {
      confirmPublic: { confirmed: "established", ...declined },
      readPublicly: {
        answered: "established",
        authorizationRequired: "terminal:authorization-required",
        ...network,
      },
    },
  },
  githubAppAccess: {
    lasting: githubLasting,
    spends: { convertManifest: ["manifestCode"] },
    once: ["registerApp", "convertManifest"],
    ends: {
      ...githubAppEnds,
      installApp: {
        installed: "established",
        approvalRequested: "terminal:awaiting-approval",
        ...declined,
        appMissing: "invalidates:app",
        abandoned: "unsure",
      },
      mintToken: {
        minted: "established",
        installationGone: "invalidates:installation",
        appRejected: "invalidates:app",
        ...network,
        ...lostReply,
      },
    },
  },
  githubUserAccess: {
    lasting: githubLasting,
    spends: {
      convertManifest: ["manifestCode"],
      exchangeUserGrant: ["userGrant"],
    },
    once: [
      "registerApp",
      "convertManifest",
      "exchangeUserGrant",
      "refreshUserToken",
    ],
    ends: {
      ...githubAppEnds,
      authorizeUser: {
        approved: "established",
        denied: "terminal:declined",
        noBrowser: "blocked",
        callbackMismatch: "blocked",
        appMissing: "invalidates:app",
        abandoned: "retry",
      },
      exchangeUserGrant: {
        exchanged: "established",
        grantRejected: "invalidates:userGrant",
        emailUnverified: "terminal:email-unverified",
        appRejected: "invalidates:app",
        ...network,
        ...lostReply,
      },
      refreshUserToken: {
        refreshed: "established",
        refreshRejected: "invalidates:userRefresh",
        appRejected: "invalidates:app",
        ...network,
        ...lostReply,
      },
      authorizeUserByDevice: {
        approved: "established",
        denied: "terminal:declined",
        deviceFlowDisabled: "blocked",
        emailUnverified: "terminal:email-unverified",
        appMissing: "invalidates:app",
        expired: "retry",
      },
    },
  },
};

const github = { githubAppAccess, githubUserAccess } as unknown as Readonly<
  Record<string, Ceremony>
>;

/** A flow of the catalog, or one of the two GitHub flows, by name. */
const anyFlow = (name: string): Ceremony => github[name] ?? flow(name);

type Parts = Pick<Ceremony, "facts" | "operators">;

/** Where a declaration and its contract differ, one line each. */
function differences({ facts, operators }: Parts, contract: Contract) {
  const out: string[] = [];
  const compare = (where: string, declared: unknown, promised: unknown) => {
    const [is, should] = [declared, promised].map((side) =>
      side === undefined ? "nothing" : JSON.stringify(side),
    );
    if (is !== should) out.push(`${where}: declares ${is}, not ${should}`);
  };
  const lasting = contract.lasting ?? {};
  for (const name of new Set([...Object.keys(facts), ...Object.keys(lasting)]))
    compare(`${name} can be lost`, facts[name]?.volatile, !(name in lasting));
  for (const step of new Set([
    ...Object.keys(operators),
    ...Object.keys(contract.ends),
  ])) {
    const declared = operators[step];
    const promised = contract.ends[step];
    if (declared === undefined || promised === undefined) {
      compare(step, declared && "a step", promised && "a step");
      continue;
    }
    compare(
      `${step} may be repeated`,
      declared.idempotent,
      !(contract.once ?? []).includes(step),
    );
    compare(`${step} spends`, declared.consumes, contract.spends?.[step] ?? []);
    for (const end of new Set([
      ...Object.keys(declared.outcomes),
      ...Object.keys(promised),
    ])) {
      const outcome = declared.outcomes[end];
      compare(`${step}.${end}`, outcome && meaning(outcome), promised[end]);
    }
  }
  return out;
}

test("every flow has a contract", () => {
  assert.deepEqual(
    [...Object.keys(catalog), ...Object.keys(github)]
      .filter((name) => !(name in contracts))
      .sort(),
    [],
  );
});

interface Mutant {
  readonly kind: "outcome" | "consumes" | "volatile" | "idempotent: false";
  readonly name: string;
  readonly parts: Parts;
}

/** The declaration with one promise taken out, once for each it makes. */
function mutants({ facts, operators }: Parts): Mutant[] {
  const out: Mutant[] = [];
  for (const [name, declared] of Object.entries(facts)) {
    if (!declared.volatile) continue;
    out.push({
      kind: "volatile",
      name: `${name} without volatile`,
      parts: {
        facts: { ...facts, [name]: { ...declared, volatile: false } },
        operators,
      },
    });
  }
  for (const [step, declared] of Object.entries(operators)) {
    const change = (
      kind: Mutant["kind"],
      name: string,
      changed: Partial<typeof declared>,
    ) =>
      out.push({
        kind,
        name: `${step} without ${name}`,
        parts: {
          facts,
          operators: { ...operators, [step]: { ...declared, ...changed } },
        },
      });
    for (const end of Object.keys(declared.outcomes)) {
      const { [end]: _dropped, ...outcomes } = declared.outcomes;
      change("outcome", end, { outcomes });
    }
    for (const spent of declared.consumes)
      change("consumes", `consumes ${spent}`, {
        consumes: declared.consumes.filter((name) => name !== spent),
      });
    if (!declared.idempotent)
      change("idempotent: false", "idempotent: false", { idempotent: true });
  }
  return out;
}

for (const [name, contract] of Object.entries(contracts)) {
  test(`${name}: it promises what its documents say, and nothing else`, () => {
    assert.deepEqual(differences(anyFlow(name), contract), []);
  });

  test(`${name}: dropping any one outcome, consumes, volatile or idempotent: false is noticed`, () => {
    const ceremony = anyFlow(name);
    const before = new Set(differences(ceremony, contract));
    const all = mutants(ceremony);
    assert.ok(all.length > 0);
    assert.deepEqual(
      all
        .filter(({ parts }) =>
          differences(parts, contract).every((line) => before.has(line)),
        )
        .map((mutant) => mutant.name),
      [],
    );
  });
}

test("the dropped promises cover all four kinds", () => {
  const seen: Record<Mutant["kind"], number> = {
    outcome: 0,
    consumes: 0,
    volatile: 0,
    "idempotent: false": 0,
  };
  for (const name of [...Object.keys(catalog), ...Object.keys(github)])
    for (const { kind } of mutants(anyFlow(name))) seen[kind] += 1;
  assert.ok(
    seen.outcome >= 300 &&
      seen.consumes >= 14 &&
      seen.volatile >= 60 &&
      seen["idempotent: false"] >= 20,
    JSON.stringify(seen),
  );
});

/**
 * What a document says can happen, and the ending that carries it as
 * "step.outcome". `left` gives the reason a flow has no ending for it.
 */
type Answer = string | { readonly left: string };

const polling: Answer = {
  left: "the host keeps polling while the request is open; nothing has ended",
};
const malformed: Answer = {
  left: "the adapter builds the request, so a malformed one is a defect in the adapter and not a way the protocol ends",
};

/** RFC 6749, section 4.1.2.1. */
const authorizationErrors = (step: string): Record<string, Answer> => ({
  invalid_request: `${step}.requestRejected`,
  unauthorized_client: `${step}.requestRejected`,
  access_denied: `${step}.declined`,
  unsupported_response_type: `${step}.requestRejected`,
  invalid_scope: `${step}.requestRejected`,
  server_error: `${step}.unavailable`,
  temporarily_unavailable: `${step}.unavailable`,
  "an unknown client or redirect address": `${step}.clientRejected`,
  "a wrong state": `${step}.stateMismatch`,
});

/** RFC 6749, section 5.2. */
const tokenErrors = (step: string, grant: string): Record<string, Answer> => ({
  invalid_request: `${step}.requestRejected`,
  invalid_client: `${step}.clientRejected`,
  invalid_grant: `${step}.${grant}`,
  unauthorized_client: `${step}.requestRejected`,
  unsupported_grant_type: `${step}.requestRejected`,
  invalid_scope: `${step}.requestRejected`,
});

/** RFC 7591, section 3.2.2. */
const registrationErrors: Record<string, Answer> = {
  invalid_redirect_uri: "registerClient.registrationRejected",
  invalid_client_metadata: "registerClient.registrationRejected",
  invalid_software_statement: {
    left: "no family sends a software statement",
  },
  unapproved_software_statement: {
    left: "no family sends a software statement",
  },
  "no registration endpoint": "registerClient.unsupported",
};

/** RFC 8628, sections 3.2 and 3.5. */
const deviceErrors: Record<string, Answer> = {
  authorization_pending: polling,
  slow_down: polling,
  access_denied: "approveOnDevice.declined",
  expired_token: "approveOnDevice.expired",
  invalid_client: "approveOnDevice.clientRejected",
  unauthorized_client: "approveOnDevice.requestRejected",
  "invalid_client from the device endpoint": "startDevice.clientRejected",
  "invalid_scope from the device endpoint": "startDevice.requestRejected",
  "no device endpoint": "startDevice.unsupported",
};

/** The registration refusals in docs/auth-scenario-doubles.md. */
const registrationRefusals: Record<string, Answer> = {
  "account-exists": "createAccount.accountExists",
  "human-challenge": "createAccount.humanChallenge",
  "consent-required": "createAccount.consentRequired",
  "choice-required": "createAccount.choiceRequired",
};

const identityErrors = (step: string): Record<string, Answer> => ({
  invalid_issuer: `${step}.issuerUntrusted`,
  invalid_signature: `${step}.proofInvalid`,
  invalid_audience: `${step}.proofInvalid`,
  invalid_client_id: `${step}.proofInvalid`,
  expired: `${step}.assertionRejected`,
  replay_detected: `${step}.assertionRejected`,
  missing_verified_email: `${step}.contactUnverified`,
  login_required: `${step}.loginRequired`,
});

const documents: Readonly<
  Record<string, Readonly<Record<string, Readonly<Record<string, Answer>>>>>
> = {
  apiKey: {
    "RFC 9110, sections 15.5.2 and 15.5.4": {
      "401": "verify.rejected",
      "403": "verify.notAllowed",
      "429": "verify.rateLimited",
    },
  },
  httpBasic: {
    "RFC 7617, section 2; RFC 9110, section 15.5.4": {
      "401": "verify.rejected",
      "403": "verify.notAllowed",
      "a colon in the user-id": {
        left: "the fact's validator refuses it before anything is sent",
      },
    },
  },
  oauthAuthorizationCode: {
    "RFC 6749, section 4.1.2.1": authorizationErrors("authorize"),
    "RFC 6749, section 5.2": tokenErrors("exchangeCode", "codeRejected"),
    "RFC 6749, section 6": tokenErrors("refresh", "refreshRejected"),
    "RFC 7591, section 3.2.2": registrationErrors,
  },
  oauthDevice: {
    "RFC 8628, sections 3.2 and 3.5": deviceErrors,
    "RFC 6749, section 6": tokenErrors("refresh", "refreshRejected"),
    "RFC 7591, section 3.2.2": registrationErrors,
  },
  oauthClientCredentials: {
    "RFC 6749, section 5.2": {
      ...tokenErrors("requestToken", "none"),
      invalid_grant: { left: "this grant type presents no grant" },
    },
  },
  oauthTokenExchange: {
    "RFC 8693, section 2.2.2": {
      "invalid_request for a token that is not acceptable":
        "exchange.subjectRejected",
      invalid_target: "exchange.notAllowed",
      invalid_client: "exchange.clientRejected",
      unauthorized_client: "exchange.requestRejected",
      unsupported_grant_type: "exchange.requestRejected",
      invalid_scope: "exchange.requestRejected",
    },
  },
  jwtAssertion: {
    "RFC 7521, section 4.1.1; RFC 7523, section 3.1": {
      ...tokenErrors("exchangeAssertion", "assertionRejected"),
      "invalid_grant for a key the server does not trust":
        "exchangeAssertion.keyRejected",
      "invalid_grant for a subject that may not have the token":
        "exchangeAssertion.notAllowed",
    },
    "docs/auth-catalog.md: key rotation": {
      "the key is gone or past its date": "signAssertion.keyUnusable",
    },
  },
  passwordSignIn: {
    "docs/auth-scenario-doubles.md": {
      "credentials-rejected": "submitPassword.rejected",
      "human-challenge": "submitPassword.humanChallenge",
      "passkey-required": "submitPassword.passkeyRequired",
      "a second factor": "finishSignIn.secondFactorRequired",
      "an address that was never confirmed":
        "finishSignIn.secondFactorRequired",
    },
    "RFC 4226, section 7.3; RFC 6238, section 5.2": {
      "a wrong or used code": "verifyOneTimeCode.codeRejected",
      "too many wrong codes": "verifyOneTimeCode.lockedOut",
    },
    "docs/auth-catalog.md: recovery": {
      "the second factor is lost": {
        left: "getting a factor back happens on the provider's own page; here the person declines",
      },
    },
  },
  magicLink: {
    "docs/auth-catalog.md: OTP / magic link / MFA": {
      "resend limits": "followLink.resendLimited",
      "expired proof": "followLink.expired",
      "reused proof": "redeemLink.tokenRejected",
      "an address that takes no mail": "followLink.notDelivered",
    },
  },
  passkey: {
    "Web Authentication Level 3, section 5.1.4": {
      NotAllowedError: "signChallenge.declined",
      "NotAllowedError with no credential": "signChallenge.noAuthenticator",
      SecurityError: "signChallenge.originRejected",
      AbortError: {
        left: "only the page itself aborts the call, when it closes the step",
      },
    },
    "Web Authentication Level 3, section 7.2": {
      "a signature that does not verify": "verifyAssertion.assertionRejected",
      "a challenge that is no longer open": "verifyAssertion.challengeExpired",
    },
  },
  federatedSignIn: {
    "SAML 2.0 Core, section 3.2.2.2": {
      Requester: "signInAtProvider.requestRejected",
      Responder: "signInAtProvider.unavailable",
      VersionMismatch: "signInAtProvider.requestRejected",
      AuthnFailed: "signInAtProvider.authenticationFailed",
      RequestDenied: "signInAtProvider.notAssigned",
      NoAuthnContext: "signInAtProvider.requestRejected",
      NoPassive: { left: "a passive sign-in is never asked for" },
      UnknownPrincipal: "signInAtProvider.authenticationFailed",
      InvalidNameIDPolicy: "signInAtProvider.requestRejected",
      UnsupportedBinding: "signInAtProvider.requestRejected",
      RequestUnsupported: "signInAtProvider.requestRejected",
      RequestVersionDeprecated: "signInAtProvider.requestRejected",
      RequestVersionTooHigh: "signInAtProvider.requestRejected",
      RequestVersionTooLow: "signInAtProvider.requestRejected",
      ProxyCountExceeded: "signInAtProvider.requestRejected",
      NoSupportedIDP: "signInAtProvider.requestRejected",
      NoAvailableIDP: "signInAtProvider.unavailable",
      PartialLogout: {
        left: "it answers a logout request, and this flow only signs in",
      },
      InvalidAttrNameOrValue: {
        left: "they answer an attribute query, and this flow sends only a sign-in request",
      },
      UnknownAttrProfile: {
        left: "they answer an attribute query, and this flow sends only a sign-in request",
      },
      ResourceNotRecognized: { left: "a sign-in request names no resource" },
      TooManyResponses: {
        left: "a sign-in asks for one response, not for a set of results",
      },
    },
    "docs/auth-catalog.md: SAML federation": {
      signature: "validateAssertion.untrusted",
      audience: "validateAssertion.audienceMismatch",
      recipient: "validateAssertion.audienceMismatch",
      expiry: "validateAssertion.replayedOrExpired",
      replay: "validateAssertion.replayedOrExpired",
    },
  },
  mutualTls: {
    "RFC 8446, section 6.2": {
      bad_certificate: "handshake.certificateRejected",
      unsupported_certificate: "handshake.certificateRejected",
      certificate_revoked: "handshake.certificateRejected",
      certificate_expired: "handshake.certificateRejected",
      certificate_unknown: "handshake.certificateRejected",
      certificate_required: "handshake.certificateRejected",
      unknown_ca: "handshake.certificateRejected",
      access_denied: "handshake.notAllowed",
      "a server certificate this side does not trust":
        "handshake.serverUntrusted",
    },
    "RFC 8705, section 3": {
      "a token bound to another certificate": {
        left: "the family holds no token; it only opens the channel",
      },
    },
  },
  openidConnect: {
    "RFC 6749, section 4.1.2.1": authorizationErrors("authenticate"),
    "OpenID Connect Core 1.0, section 3.1.2.6": {
      interaction_required: "authenticate.interactionRequired",
      login_required: "authenticate.interactionRequired",
      consent_required: "authenticate.interactionRequired",
      account_selection_required: "authenticate.accountSelectionRequired",
      invalid_request_uri: "authenticate.requestRejected",
      invalid_request_object: "authenticate.requestRejected",
      request_not_supported: "authenticate.requestRejected",
      request_uri_not_supported: "authenticate.requestRejected",
      registration_not_supported: "authenticate.requestRejected",
    },
    "RFC 6749, section 5.2": tokenErrors("exchangeCode", "codeRejected"),
    "RFC 7591, section 3.2.2": registrationErrors,
    "RFC 9207, section 2.4": {
      "a wrong issuer": "authenticate.issuerMismatch",
    },
  },
  accountChoice: {
    "RFC 8628, sections 3.2 and 3.5": deviceErrors,
    "RFC 7591, section 3.2.2": registrationErrors,
    "docs/auth-catalog.md: Account sign-in with a choice after approval": {
      denial: "approveOnDevice.declined",
      expiry: "approveOnDevice.expired",
      slow_down: polling,
      "refused choice": "bindChosenTarget.choiceRefused",
      "session ended": "chooseTarget.sessionEnded",
      "session ended before the choice is asked for":
        "bindOnlyTarget.sessionEnded",
      "session ended after the choice": "bindChosenTarget.sessionEnded",
      "other user": "bindOnlyTarget.differentUser",
      "other user, after the choice": "bindChosenTarget.differentUser",
    },
    "docs/live-auth.md: The choice after approval": {
      "more than one permitted target": "bindOnlyTarget.choiceRequired",
      "a listing that was cut off": "bindOnlyTarget.choiceRequired",
      "nothing permitted": "bindOnlyTarget.nothingPermitted",
    },
  },
  authMdAnonymous: {
    "auth.md for apps": {
      invalid_request: malformed,
      "no anonymous registration": "registerAgent.unsupported",
      "too many registrations": "registerAgent.rateLimited",
      "an expired assertion": "exchangeAssertion.assertionRejected",
    },
  },
  authMdClaim: {
    "auth.md for apps": {
      invalid_request: malformed,
      invalid_claim_token: "startClaim.claimExpired",
      claimed_or_in_flight: "startClaim.alreadyClaimed",
      claim_expired: "approveClaim.claimExpired",
      authorization_pending: polling,
      slow_down: polling,
      expired_token: "approveClaim.codeExpired",
    },
  },
  authMdServiceAuth: {
    "auth.md for apps": {
      "invalid_request for the address": "requestAccess.emailRejected",
      "no service_auth": "requestAccess.unsupported",
      claim_expired: "approveAccess.claimExpired",
      invalid_claim_token: "approveAccess.claimExpired",
      authorization_pending: polling,
      slow_down: polling,
      expired_token: "approveAccess.codeExpired",
      "a revoked registration": "exchangeClaimedAssertion.assertionRejected",
    },
    "docs/auth-catalog.md: auth.md service_auth": {
      denial: "approveAccess.declined",
      expiry: "approveAccess.codeExpired",
      "identity mismatch": "approveAccess.identityMismatch",
    },
  },
  authMdIdentityAssertion: {
    "auth.md for apps: registration": {
      ...identityErrors("registerIdentity"),
      invalid_request: malformed,
      interaction_required: "registerIdentity.interactionRequired",
      "no identity assertion": "registerIdentity.unsupported",
    },
    "auth.md for apps: first link": {
      ...identityErrors("startLink"),
      interaction_required: "startLink.started",
      authorization_pending: polling,
      slow_down: polling,
      expired_token: "approveLink.codeExpired",
      claim_expired: "approveLink.claimExpired",
    },
    "auth.md for apps: revocation": {
      "identity-assertion-revoked":
        "exchangeClaimedAssertion.assertionRejected",
    },
    "docs/auth-catalog.md: auth.md identity assertion": {
      "consent refused": "confirmIdentity.declined",
      "untrusted issuer": "registerIdentity.issuerUntrusted",
      "invalid proof": "registerIdentity.proofInvalid",
      reauthentication: "registerIdentity.loginRequired",
      "step-up": "registerIdentity.interactionRequired",
    },
  },
  accountRegistration: {
    "docs/auth-scenario-doubles.md": registrationRefusals,
    "docs/auth-catalog.md: OTP / magic link / MFA": {
      "resend limits": "enterConfirmationCode.resendLimited",
      "wrong code": "confirmAddress.codeRejected",
      "expired proof": "confirmAddress.codeRejected",
    },
  },
  accountRegistrationByLink: {
    "docs/auth-scenario-doubles.md": {
      ...registrationRefusals,
      "a person who says they finished and did not": "readAccount.notConfirmed",
    },
    "docs/auth-catalog.md: OTP / magic link / MFA": {
      "resend limits": "followConfirmationLink.resendLimited",
      "expired proof": "readAccount.notConfirmed",
    },
  },
  accountRegistrationUnconfirmed: {
    "docs/auth-scenario-doubles.md": registrationRefusals,
  },
  totpEnrolment: {
    "RFC 4226, section 7.3; RFC 6238, section 5.2": {
      "a wrong or used code": "confirmEnrolment.codeRejected",
      "too many wrong codes": "confirmEnrolment.lockedOut",
    },
  },
  mcpAuthorization: {
    "RFC 6749, section 4.1.2.1": authorizationErrors("authorize"),
    "RFC 6749, section 5.2": tokenErrors("exchangeCode", "codeRejected"),
    "RFC 6749, section 6": tokenErrors("refresh", "refreshRejected"),
    "RFC 7591, section 3.2.2": registrationErrors,
    "RFC 8707, section 2": {
      "invalid_target from the authorization endpoint":
        "authorize.resourceRejected",
      "invalid_target from the token endpoint": "exchangeCode.resourceRejected",
      "invalid_target for a refresh": "refresh.resourceRejected",
    },
    "docs/auth-catalog.md: MCP HTTP authorization": {
      "missing discovery": "discoverResource.unsupported",
      "missing PKCE": "discoverServer.pkceUnsupported",
      "invalid resource": "discoverResource.resourceMismatch",
      "insufficient scopes": "callServer.insufficientScope",
    },
  },
  requestSigning: {
    "RFC 9421, sections 3.2 and 5": {
      "a component that cannot be covered": "signRequest.componentMissing",
      "a signature that does not verify": "sendSigned.signatureInvalid",
      "a signature outside its time": "sendSigned.signatureExpired",
      "a nonce seen before": "sendSigned.signatureReplayed",
      "Accept-Signature": "sendSigned.differentSignatureRequested",
      "an unknown key": "sendSigned.keyRejected",
    },
  },
  webBotAuth: {
    "docs/auth-scenario-doubles.md": {
      "a lapsed signature": "presentSignature.signatureExpired",
      "a key the directory never published":
        "presentSignature.keyNotInDirectory",
    },
  },
  publicAccess: {
    "docs/auth-catalog.md: Public / no authentication": {
      "the resource later requires authorization":
        "readPublicly.authorizationRequired",
    },
  },
  githubAppAccess: {
    "GitHub: registering an app from a manifest; installing an app": {
      "a code that is an hour old": "convertManifest.codeRejected",
      "an app made under another account": "convertManifest.wrongOwner",
      "an installation an owner has to approve": "installApp.approvalRequested",
      "a suspended installation": "mintToken.installationGone",
    },
  },
  githubUserAccess: {
    "GitHub: generating a user access token": {
      access_denied: "authorizeUser.denied",
      bad_verification_code: "exchangeUserGrant.grantRejected",
      bad_refresh_token: "refreshUserToken.refreshRejected",
      incorrect_client_credentials: "exchangeUserGrant.appRejected",
      device_flow_disabled: "authorizeUserByDevice.deviceFlowDisabled",
      expired_token: "authorizeUserByDevice.expired",
      authorization_pending: polling,
      slow_down: polling,
      unverified_user_email: "exchangeUserGrant.emailUnverified",
      "unverified_user_email in the device flow":
        "authorizeUserByDevice.emailUnverified",
      redirect_uri_mismatch: "authorizeUser.callbackMismatch",
      unsupported_grant_type: malformed,
      incorrect_device_code: malformed,
    },
  },
};

/** "step.outcome" is an outcome the flow declares. */
function declares(name: string, ending: string): boolean {
  const [step, outcome] = ending.split(".") as [string, string];
  return anyFlow(name).operators[step]?.outcomes[outcome] !== undefined;
}

test("every flow names the documents its endings come from", () => {
  assert.deepEqual(
    Object.keys(contracts).filter((name) => !(name in documents)),
    [],
  );
});

for (const [name, sources] of Object.entries(documents)) {
  test(`${name}: everything its documents say can happen has an ending, or a reason it has none`, () => {
    const missing = Object.entries(sources).flatMap(([source, says]) =>
      Object.entries(says).flatMap(([event, answer]) => {
        if (typeof answer !== "string") {
          assert.ok(answer.left.length > 0);
          return [];
        }
        return declares(name, answer)
          ? []
          : [`${source}: ${event} needs ${answer}`];
      }),
    );
    assert.deepEqual(missing, []);
  });
}

test("a user-id with a colon is refused before it is sent (RFC 7617, section 2)", async () => {
  const schema = catalog.httpBasic.facts.entered.value.schema as StandardSchema;
  const refuses = async (value: unknown): Promise<boolean> =>
    ((await schema["~standard"].validate(value)).issues?.length ?? 0) > 0;
  assert.equal(await refuses({ username: "ada", password: "a:b" }), false);
  assert.equal(await refuses({ username: "a:da", password: "ab" }), true);
});

/** The rows of the first table under a heading, or in the whole document. */
function tableRows(path: string, firstColumn: string): string[] {
  const lines = readFileSync(
    new URL(`../../${path}`, import.meta.url),
    "utf8",
  ).split("\n");
  const at = lines.findIndex((line) => line.startsWith(`| ${firstColumn} `));
  assert.ok(at >= 0, `${path} has no table that starts with ${firstColumn}`);
  const rows: string[] = [];
  for (let next = at + 2; lines[next]?.startsWith("|"); next += 1)
    rows.push((lines[next]?.split(" | ")[0] ?? "").slice(1).trim());
  return rows;
}

test("every family in docs/auth-catalog.md is declared", () => {
  const families: Readonly<Record<string, readonly string[]>> = {
    "API key / personal access token": ["apiKey"],
    "HTTP Basic": ["httpBasic"],
    "Forms/session auth": [
      "passwordSignIn",
      "accountRegistration",
      "accountRegistrationUnconfirmed",
    ],
    "OAuth authorization code + PKCE": ["oauthAuthorizationCode"],
    "OAuth device authorization": ["oauthDevice"],
    "Account sign-in with a choice after approval": ["accountChoice"],
    "auth.md anonymous + claim": ["authMdAnonymous", "authMdClaim"],
    "auth.md service_auth": ["authMdServiceAuth"],
    "auth.md identity assertion": ["authMdIdentityAssertion"],
    "OpenID Connect": ["openidConnect"],
    "SAML federation": ["federatedSignIn"],
    "Passkeys / WebAuthn": ["passkey"],
    "OTP / magic link / MFA": [
      "magicLink",
      "passwordSignIn",
      "totpEnrolment",
      "accountRegistrationByLink",
    ],
    "Client credentials / JWT assertions": [
      "oauthClientCredentials",
      "jwtAssertion",
    ],
    "MCP HTTP authorization": ["mcpAuthorization"],
    "Public / no authentication": ["publicAccess"],
    "Certificate / workload federation / token exchange": [
      "mutualTls",
      "oauthTokenExchange",
    ],
  };
  assert.deepEqual(
    tableRows("docs/auth-catalog.md", "Family / profile"),
    Object.keys(families),
  );
  assert.deepEqual(
    Object.values(families)
      .flat()
      .filter((name) => !(name in catalog)),
    [],
  );
});

test("every scenario in docs/auth-scenario-doubles.md has a flow, or a reason it has none", () => {
  const driver =
    "how the browser driver stops on a page; the provider ended nothing";
  const actor =
    "delegation adds an actor to the authorization code flow under a draft that is not settled";
  const scenarios: Readonly<Record<string, Answer>> = {
    "sign-in": "passwordSignIn",
    "sign-in-rejected": "passwordSignIn.submitPassword.rejected",
    "sign-in-after-provider-fault": "passwordSignIn.submitPassword.unavailable",
    "sign-in-unverified-account":
      "passwordSignIn.finishSignIn.secondFactorRequired",
    "sign-in-human-challenge": "passwordSignIn.submitPassword.humanChallenge",
    "sign-in-form-targets-another-origin": { left: driver },
    "registration-with-emailed-code": "accountRegistration",
    "registration-enrolls-an-authenticator": "totpEnrolment",
    "registration-with-confirmation-link": "accountRegistrationByLink",
    "registration-requiring-terms": "accountRegistration",
    "registration-terms-accepted-by-a-person": "accountRegistration",
    "registration-terms-with-nobody-to-accept":
      "accountRegistration.createAccount.consentRequired",
    "registration-leaves-the-newsletter-alone": "accountRegistration",
    "registration-with-a-region-choice": "accountRegistrationUnconfirmed",
    "registration-region-chosen-by-a-person": "accountRegistrationUnconfirmed",
    "registration-region-with-nobody-to-choose":
      "accountRegistrationUnconfirmed.createAccount.choiceRequired",
    "registration-address-already-in-use":
      "accountRegistration.createAccount.accountExists",
    "registration-recovers-with-fresh-address": {
      left: "a run is for one address; another address is another run",
    },
    "registration-started-from-sign-in": "accountRegistration",
    "registration-human-challenge":
      "accountRegistration.createAccount.humanChallenge",
    "sign-in-with-second-factor":
      "passwordSignIn.finishSignIn.secondFactorRequired",
    "authorization-code-with-consent": "oauthAuthorizationCode",
    "authorization-code-denied": "oauthAuthorizationCode.authorize.declined",
    "authorization-requires-registration-first": {
      left: "registering happens on the provider's page, inside the hand-off",
    },
    "device-approval": "oauthDevice",
    "device-code-entered-by-a-person": "oauthDevice",
    "device-code-with-nobody-to-enter-it": { left: driver },
    "device-authorization-with-consent": "oauthDevice",
    "device-link-with-its-code-goes-to-a-person": "oauthDevice",
    "page-without-any-ceremony": { left: driver },
    "inert-sign-in-control": { left: driver },
    "sign-in-that-never-accepts": { left: driver },
    "challenge-cleared-by-a-person": {
      left: "the person clears it in the page the browser driver holds",
    },
    "challenge-declined-by-a-person": { left: driver },
    "challenge-claimed-without-clearing-it":
      "passwordSignIn.submitPassword.humanChallenge",
    "passkey-handed-to-a-person": "passkey",
    "passkey-required-with-nobody-to-ask":
      "passwordSignIn.submitPassword.passkeyRequired",
    "conditional-passkey-needs-no-person": "passwordSignIn",
    "basic-dialog-answered-by-a-person": "httpBasic",
    "basic-dialog-with-nobody-to-ask": { left: driver },
    "access-token-issued-for-private-collection": "apiKey",
    "anonymous-access-then-claim": "authMdClaim",
    "application-registered-and-installed": "githubAppAccess",
    "openid-connect-identity": "openidConnect",
    "saml-post-binding": "federatedSignIn",
    "mcp-authorization-with-resource-binding": "mcpAuthorization",
    "public-resource-needs-no-ceremony": "publicAccess",
    "delegated-authorization": { left: actor },
    "delegated-authorization-needs-the-agent-to-authenticate": { left: actor },
    "delegated-authorization-unknown-agent": { left: actor },
    "signed-agent-passes-the-bot-gate": "webBotAuth",
    "unsigned-agent-meets-the-bot-gate": {
      left: "the agent has no key, so the flow does not start",
    },
    "expired-signature-is-not-a-signature":
      "webBotAuth.presentSignature.signatureExpired",
    "unknown-signing-key-is-refused":
      "webBotAuth.presentSignature.keyNotInDirectory",
  };
  assert.deepEqual(
    tableRows("docs/auth-scenario-doubles.md", "Scenario").map((cell) =>
      cell.replaceAll("`", ""),
    ),
    Object.keys(scenarios),
  );
  assert.deepEqual(
    Object.entries(scenarios).flatMap(([scenario, answer]) => {
      if (typeof answer !== "string") return [];
      const [name, ...ending] = answer.split(".") as [string, ...string[]];
      const known = name in catalog || name in github;
      return known && (ending.length === 0 || declares(name, ending.join(".")))
        ? []
        : [`${scenario} needs ${answer}`];
    }),
    [],
  );
});

/**
 * How long each person's step stays open, or why nothing closes it. What the
 * clock knows is only that nobody answered, so the outcome recorded may not say
 * that a code or a link is gone: the provider's answer says that.
 */
type Deadline =
  | {
      readonly minutes: number;
      readonly outcome: string;
      readonly why: string;
    }
  | { readonly none: string };

const form: Deadline = {
  none: "nothing at the provider is waiting for the form, so it stays open until the person answers",
};
const handOff: Deadline = {
  minutes: 10,
  outcome: "abandoned",
  why: "the server keeps the state of a browser hand-off for ten minutes",
};
const emailed: Deadline = {
  minutes: 15,
  outcome: "unanswered",
  why: "the server keeps an emailed verification for fifteen minutes",
};
const authMdCode: Deadline = {
  minutes: 10,
  outcome: "unanswered",
  why: "auth.md gives a user code ten minutes at most",
};
const githubHandOff: Deadline = {
  minutes: 60,
  outcome: "abandoned",
  why: "the server keeps a GitHub hand-off, and GitHub keeps a manifest code, for one hour",
};

const deadlines: Readonly<Record<string, Readonly<Record<string, Deadline>>>> =
  {
    apiKey: { collect: form },
    httpBasic: { collect: form },
    oauthAuthorizationCode: { authorize: handOff },
    oauthDevice: {
      approveOnDevice: {
        minutes: 30,
        outcome: "unanswered",
        why: "RFC 8628, section 3.2, gives a device code 1800 seconds in its example; a provider that gives less says so when it is polled",
      },
    },
    oauthClientCredentials: {},
    oauthTokenExchange: {},
    jwtAssertion: {},
    passwordSignIn: {
      enterPassword: form,
      enterOneTimeCode: {
        minutes: 10,
        outcome: "unanswered",
        why: "the provider holds the half-finished sign-in open only for a short time",
      },
    },
    magicLink: { askAddress: form, followLink: emailed },
    passkey: {
      signChallenge: {
        minutes: 5,
        outcome: "unanswered",
        why: "Web Authentication Level 3, section 15.1, recommends 300000 milliseconds",
      },
    },
    federatedSignIn: { signInAtProvider: handOff },
    mutualTls: {},
    openidConnect: { authenticate: handOff },
    accountChoice: {
      approveOnDevice: {
        minutes: 30,
        outcome: "unanswered",
        why: "the same step as in oauthDevice",
      },
      chooseTarget: {
        minutes: 10,
        outcome: "unanswered",
        why: "a sign-in is held in custody while the choice is open, and should not be held for ever",
      },
    },
    authMdAnonymous: {},
    authMdClaim: {
      askEmail: {
        none: "a registration can be claimed for as long as its claim token lasts, and starting the claim says when it has run out",
      },
      approveClaim: authMdCode,
    },
    authMdServiceAuth: { askEmail: form, approveAccess: authMdCode },
    authMdIdentityAssertion: { confirmIdentity: form, approveLink: authMdCode },
    accountRegistration: {
      enterDetails: form,
      enterConfirmationCode: emailed,
    },
    accountRegistrationByLink: {
      enterDetails: form,
      followConfirmationLink: emailed,
    },
    accountRegistrationUnconfirmed: { enterDetails: form },
    totpEnrolment: {
      addToAuthenticator: {
        minutes: 10,
        outcome: "unanswered",
        why: "the provider keeps a key that is not active only for a short time",
      },
    },
    mcpAuthorization: { authorize: handOff },
    requestSigning: {},
    webBotAuth: {},
    publicAccess: { confirmPublic: form },
    githubAppAccess: {
      chooseTarget: form,
      registerApp: githubHandOff,
      installApp: githubHandOff,
    },
    githubUserAccess: {
      chooseTarget: form,
      registerApp: githubHandOff,
      authorizeUser: githubHandOff,
      authorizeUserByDevice: {
        minutes: 15,
        outcome: "expired",
        why: "GitHub gives a device code 900 seconds, and this step holds the code itself",
      },
    },
  };

test("every flow has a line in the table of deadlines", () => {
  assert.deepEqual(
    [...Object.keys(catalog), ...Object.keys(github)].filter(
      (name) => !(name in deadlines),
    ),
    [],
  );
});

for (const [name, steps] of Object.entries(deadlines)) {
  test(`${name}: every person's step closes at its deadline, or has a reason to stay open`, () => {
    const people = Object.entries(anyFlow(name).operators).filter(
      ([, { actor }]) => actor === "human",
    );
    assert.deepEqual(
      Object.fromEntries(
        people.map(([step, { expires }]) => [step, expires ?? "stays open"]),
      ),
      Object.fromEntries(
        Object.entries(steps).map(([step, deadline]) => [
          step,
          "none" in deadline
            ? "stays open"
            : { after: deadline.minutes * 60_000, outcome: deadline.outcome },
        ]),
      ),
    );
    for (const [step, { expires, outcomes, interface: spec }] of people) {
      if (expires === undefined) continue;
      const outcome = outcomes[expires.outcome] as OutcomeDecl;
      assert.ok(
        ["retry", "unsure"].includes(outcome.effect.kind),
        `${step}: the clock cannot show ${meaning(outcome)}`,
      );
      assert.ok(
        !spec?.actions.some((action) => action.outcome === expires.outcome),
        `${step}: a person can report "${expires.outcome}", so it does not mean that nobody answered`,
      );
      assert.doesNotMatch(
        outcome.description,
        /\b(entered|opened|confirmed|approved|signed)\b/,
        `${step}: the clock does not know what the person did elsewhere`,
      );
    }
  });
}

test("when only the clock runs out the same device code is shown again, and the provider says when it is gone", async () => {
  const minute = 60_000;
  let clock = Date.UTC(2026, 0, 1);
  let started = 0;
  type Device = typeof catalog.oauthDevice;
  const adapters: Adapters<Device["facts"], Device["operators"]> = {
    probes: {
      client: async () => ({ held: true, value: { clientId: "client" } }),
      accessToken: async () => ({ held: false }),
    },
    operators: {
      registerClient: async () => ({ outcome: "unsupported" }),
      refresh: async () => ({ outcome: "refreshRejected" }),
      startDevice: async () => {
        started += 1;
        return {
          outcome: "started",
          values: {
            deviceGrant: {
              userCode: `CODE-${started}`,
              verificationUri: "https://provider.example/device",
            },
          },
        };
      },
    },
  };
  const journal = memoryJournal([]);
  const vault = memoryVault();
  const call = (answer?: Parameters<typeof advance>[2]) =>
    advance(
      catalog.oauthDevice,
      { runId: "run", adapters, journal, vault, now: () => clock },
      answer,
    );

  const first = await call();
  assert.ok(first.status === "awaiting");
  assert.equal(first.request.operator, "approveOnDevice");
  assert.equal(first.wakeAt, clock + 30 * minute);

  clock += 30 * minute;
  const second = await call();
  assert.ok(second.status === "awaiting");
  assert.notEqual(second.request.requestId, first.request.requestId);
  assert.equal(second.request.operator, "approveOnDevice");
  assert.equal(started, 1, "the clock says nothing about the code");

  const third = await call({
    requestId: second.request.requestId,
    outcome: "expired",
  });
  assert.ok(third.status === "awaiting");
  assert.equal(third.request.operator, "approveOnDevice");
  assert.equal(started, 2, "the provider said the code was gone");
});

/** The flows that are checked under a bound, and how far they go without one. */
const underBounds: readonly {
  readonly name: string;
  readonly bound: Bound;
  readonly ceremony: () => Ceremony;
  readonly invalidations: number;
}[] = [
  ...Object.entries(expected).flatMap(([name, { bounded }]) =>
    bounded === undefined
      ? []
      : [
          {
            name,
            bound: bounded,
            ceremony: () => flow(name),
            invalidations: 1,
          },
        ],
  ),
  {
    name: "githubUserAccess",
    bound: githubUserBound,
    ceremony: () => anyFlow("githubUserAccess"),
    invalidations: 2,
  },
  {
    name: "sign-in-and-enrol",
    bound: signInAndEnrolBound,
    ceremony: signInAndEnrol,
    invalidations: 1,
  },
  {
    name: "passkey-or-password",
    bound: passkeyOrPasswordBound,
    ceremony: passkeyOrPassword,
    invalidations: 1,
  },
];

/** A flow with fewer states than this is explored whole, in about a second. */
const SMALL = 250_000;

for (const { name, bound, ceremony, invalidations } of underBounds) {
  test(`${name}: it is too large to be explored whole in every run`, () => {
    assert.ok(bound.states > SMALL);
    const result = check(ceremony(), { invalidations, maxStates: SMALL });
    assert.equal(result.complete, false);
    assert.deepEqual(result.violations, []);
  });

  // The measurement behind each reason. It takes minutes and gigabytes, so it
  // runs when it is asked for:
  //   KERNEL_UNBOUNDED=1 node --max-old-space-size=8192 \
  //     --no-experimental-webstorage --import tsx --test tests/kernel/flows.test.ts
  if (process.env.KERNEL_UNBOUNDED === "1")
    test(`${name}: without a bound every property holds, in the stated number of states`, () => {
      const result = check(ceremony(), {
        invalidations,
        maxStates: Infinity,
      });
      assert.equal(result.complete, true);
      assert.deepEqual(result.violations, []);
      assert.equal(result.states, bound.states);
    });
}

/*
 * A flow is asked for some access: scopes, an audience, a tenant. A token is
 * the goal fact only when it covers what was asked: every scope, at the same
 * audience, in the same tenant. A token for another audience or tenant is
 * another fact.
 *
 * The provider below keeps the truth about every token it issued, so a run is
 * judged by what its token can do and never by what a value says about itself.
 * Token values keep the shapes the catalog declares. One field is added: an
 * access token's value may carry `scope`, the space-separated scopes the
 * provider stated. RFC 6749, section 5.1, has a provider state them when they
 * differ from what was requested and lets it leave them out otherwise.
 */

const covers = (held: Access, asked: Access): boolean =>
  held.audience === asked.audience &&
  held.tenant === asked.tenant &&
  asked.scopes.every((scope) => held.scopes.includes(scope));

const sameSlot = (a: Access, b: Access): boolean =>
  a.audience === b.audience && a.tenant === b.tenant;

const RESOURCE = "https://mcp.example/";
const EXPIRES = "2030-01-01T00:00:00Z";

/** One approval by a person, or one grant to the application itself. */
interface Grant {
  readonly access: Access;
  code: boolean;
  refresh: string | undefined;
}

interface Issued {
  readonly access: Access;
  readonly grant: Grant;
  live: boolean;
}

class AccessProvider {
  readonly grants: Grant[] = [];
  readonly codes = new Map<string, Grant>();
  readonly accessTokens = new Map<string, Issued>();
  readonly refreshTokens = new Map<string, Grant>();
  /** Token requests answered, by the operator that made them. */
  readonly calls: string[] = [];
  /** The provider states every token's scopes, not only when it has to. */
  states = true;
  refreshDown = false;
  exchangeDown = false;
  /** Scopes the person or the provider takes out of whatever is approved. */
  withheld: readonly string[] = [];
  #next = 0;

  id(kind: string): string {
    this.#next += 1;
    return `${kind}-${this.#next}`;
  }

  expireAccess(): void {
    for (const token of this.accessTokens.values()) token.live = false;
  }

  revokeRefresh(): void {
    this.refreshTokens.clear();
    for (const grant of this.grants) grant.refresh = undefined;
  }

  approve(asked: Access, code: boolean): Grant {
    const grant: Grant = {
      access: {
        ...asked,
        scopes: asked.scopes.filter((s) => !this.withheld.includes(s)),
      },
      code,
      refresh: undefined,
    };
    this.grants.push(grant);
    return grant;
  }

  /** A token pair under `grant`, as an answer to a run that asked for `asked`. */
  issue(grant: Grant, access: Access, asked: Access) {
    const token = this.id("access");
    this.accessTokens.set(token, { access, grant, live: true });
    if (grant.refresh !== undefined) this.refreshTokens.delete(grant.refresh);
    grant.refresh = this.id("refresh");
    this.refreshTokens.set(grant.refresh, grant);
    const wider = access.scopes.some((scope) => !asked.scopes.includes(scope));
    return {
      accessToken: this.value(
        token,
        this.states || wider || this.withheld.length > 0,
      ),
      refreshToken: grant.refresh,
    };
  }

  value(token: string, states = this.states) {
    const issued = this.accessTokens.get(token) as Issued;
    return {
      token,
      expiresAt: EXPIRES,
      ...(states ? { scope: issued.access.scopes.join(" ") } : {}),
    };
  }

  /**
   * Whether the latest approval for this audience and tenant still leads to a
   * token for `asked` with nobody being asked again.
   */
  reachable(asked: Access): boolean {
    const latest = this.grants.findLast((g) => sameSlot(g.access, asked));
    return (
      latest !== undefined &&
      this.#leads(latest, asked, !this.exchangeDown, !this.refreshDown)
    );
  }

  /** Whether any approval ever given does, if every endpoint answers. */
  possible(asked: Access): boolean {
    return this.grants.some((grant) => this.#leads(grant, asked, true, true));
  }

  #leads(
    grant: Grant,
    asked: Access,
    exchanges: boolean,
    refreshes: boolean,
  ): boolean {
    if (
      [...this.accessTokens.values()].some(
        (token) =>
          token.grant === grant && token.live && covers(token.access, asked),
      )
    )
      return true;
    if (!covers(grant.access, asked)) return false;
    return (
      (grant.code && exchanges) || (grant.refresh !== undefined && refreshes)
    );
  }
}

/** The machine side of every flow here, for a run that asks for `asked`. */
function accessAdapters(
  provider: AccessProvider,
  asked: Access,
): Adapters<Facts, Operators> {
  type Values = Readonly<Record<string, any>>;
  const act =
    (id: string, run: (values: Values) => unknown) =>
    async (context: { readonly values: Values }) => {
      provider.calls.push(id);
      return run(context.values);
    };
  type Read = { read(fact: string): Promise<unknown> };
  const live = async ({ read }: Read): Promise<string | undefined> => {
    const held = (await read("accessToken")) as { token: string } | undefined;
    return held && provider.accessTokens.get(held.token)?.live
      ? held.token
      : undefined;
  };
  /** One client-authenticated request that needs no person. */
  const direct = () => {
    const grant = provider.approve(asked, false);
    const { accessToken } = provider.issue(grant, grant.access, asked);
    return { accessToken };
  };
  return {
    probes: {
      client: async ({ read }: Read) => {
        const value = await read("client");
        return value === undefined ? { held: false } : { held: true, value };
      },
      clientSecret: async () => ({
        held: true,
        value: { clientId: "client", clientSecret: "secret" },
      }),
      subjectToken: async () => ({ held: true, value: "subject" }),
      accessToken: async (context: Read) => {
        const token = await live(context);
        return token === undefined
          ? { held: false }
          : { held: true, value: provider.value(token) };
      },
      // One harmless call: it says the token works, not what more it may do.
      resourceAccess: async (context: Read) =>
        (await live(context)) === undefined
          ? { held: false }
          : { held: true, value: true },
    },
    operators: {
      discoverResource: act("discoverResource", () => ({
        outcome: "discovered",
        values: {
          resourceMetadata: {
            resource: RESOURCE,
            authorizationServer: "https://as.example/",
          },
        },
      })),
      discoverServer: act("discoverServer", () => ({
        outcome: "discovered",
        values: {
          serverMetadata: {
            issuer: "https://as.example/",
            authorizationEndpoint: "https://as.example/authorize",
            tokenEndpoint: "https://as.example/token",
            clientIdMetadataDocumentSupported: true,
            issuerInResponse: true,
          },
        },
      })),
      identifyClient: act("identifyClient", () => ({
        outcome: "identified",
        values: { client: { clientId: "client" } },
      })),
      registerClient: act("registerClient", () => ({
        outcome: "registered",
        values: { client: { clientId: "client" } },
      })),
      startDevice: act("startDevice", () => ({
        outcome: "started",
        values: {
          deviceGrant: {
            userCode: "CODE",
            verificationUri: "https://as.example/device",
          },
        },
      })),
      exchangeCode: act("exchangeCode", ({ authorizationCode }) => {
        if (provider.exchangeDown) return { outcome: "unavailable" };
        const grant = provider.codes.get(authorizationCode.code);
        if (grant === undefined || !grant.code)
          return { outcome: "codeRejected" };
        grant.code = false;
        return {
          outcome: "exchanged",
          values: provider.issue(grant, grant.access, asked),
        };
      }),
      refresh: act("refresh", ({ refreshToken }) => {
        if (provider.refreshDown) return { outcome: "unavailable" };
        const grant = provider.refreshTokens.get(refreshToken);
        if (grant === undefined) return { outcome: "refreshRejected" };
        // RFC 6749, section 6: a refresh asks for no scope the person did not
        // approve. The new refresh token keeps the scopes of the old one.
        if (!covers(grant.access, asked)) return { outcome: "requestRejected" };
        return {
          outcome: "refreshed",
          values: provider.issue(grant, asked, asked),
        };
      }),
      callServer: act("callServer", ({ accessToken }) =>
        provider.accessTokens.get(accessToken.token)?.live
          ? { outcome: "answered", values: { resourceAccess: true } }
          : { outcome: "tokenRejected" },
      ),
      requestToken: act("requestToken", () => ({
        outcome: "issued",
        values: direct(),
      })),
      exchange: act("exchange", () => ({
        outcome: "exchanged",
        values: direct(),
      })),
    },
  } as unknown as Adapters<Facts, Operators>;
}

/** What the host hands over when the person approved, by operator. */
function approval(
  provider: AccessProvider,
  operator: string,
  asked: Access,
  mcp: boolean,
): Readonly<Record<string, unknown>> {
  if (operator === "approveOnDevice") {
    const grant = provider.approve(asked, false);
    return provider.issue(grant, grant.access, asked);
  }
  assert.equal(operator, "authorize");
  const grant = provider.approve(asked, true);
  const code = provider.id("code");
  provider.codes.set(code, grant);
  const scope = grant.access.scopes.join(" ");
  return {
    authorizationCode: { code, verifier: "verifier" },
    ...(mcp
      ? { grant: { resource: RESOURCE, ...(scope ? { scope } : {}) } }
      : {}),
  };
}

/** One host: one provider and one vault that every run shares. */
function host(name: string) {
  const provider = new AccessProvider();
  const vault = memoryVault();
  let runs = 0;
  const run = async (
    asked: Access,
    adapters = accessAdapters(provider, asked),
  ): Promise<{ status: RunStatus; consents: number }> => {
    runs += 1;
    const flowAsked = asking(flow(name), asked);
    const entries: JournalEntry[] = [];
    const deps = {
      runId: `run-${runs}`,
      adapters,
      journal: memoryJournal(entries),
      vault,
    };
    let consents = 0;
    let answer: HumanAnswer | undefined;
    for (;;) {
      const status = await flowAsked.advance(deps, answer);
      if (status.status !== "awaiting") return { status, consents };
      consents += 1;
      assert.ok(consents <= 10, "the person is asked without end");
      const { requestId, operator } = status.request;
      answer = {
        requestId,
        outcome: "approved",
        values: approval(
          provider,
          operator,
          asked,
          name === "mcpAuthorization",
        ),
      };
    }
  };
  /** What the token this request ends with can really do. */
  const holds = async (asked: Access): Promise<Issued | undefined> => {
    const value = (await asking(flow(name), asked)
      .view(vault)
      .get("accessToken")) as { token: string } | undefined;
    return value && provider.accessTokens.get(value.token);
  };
  const covered = async (asked: Access): Promise<boolean> => {
    const token = await holds(asked);
    return token !== undefined && token.live && covers(token.access, asked);
  };
  const succeeds = async (asked: Access): Promise<number> => {
    const { status, consents } = await run(asked);
    assert.equal(status.status, "success", JSON.stringify(status));
    const token = await holds(asked);
    assert.ok(token !== undefined, "a run that succeeded holds a token");
    assert.ok(token.live);
    assert.ok(
      covers(token.access, asked),
      `asked for ${JSON.stringify(asked)}, holds ${JSON.stringify(token.access)}`,
    );
    return consents;
  };
  return { provider, vault, run, holds, covered, succeeds };
}

const read: Access = { scopes: ["read"] };
const readWrite: Access = { scopes: ["read", "write"] };

/** Flows in which a person approves what a token may do. */
const consenting = [
  "oauthAuthorizationCode",
  "oauthDevice",
  "mcpAuthorization",
] as const;

for (const name of consenting) {
  test(`${name}: asking for more scope than is held asks the person again`, async () => {
    const { succeeds } = host(name);
    assert.equal(await succeeds(read), 1);
    assert.equal(await succeeds(readWrite), 1);
  });

  test(`${name}: asking for the same scope or less asks nobody`, async () => {
    const { provider, succeeds } = host(name);
    assert.equal(await succeeds(readWrite), 1);
    assert.equal(await succeeds({ scopes: ["write", "read", "read"] }), 0);
    assert.equal(await succeeds(read), 0);
    assert.equal(await succeeds({ scopes: [] }), 0);
    provider.expireAccess();
    assert.equal(await succeeds(read), 0, "a refresh is enough");
  });

  test(`${name}: a refresh for less scope does not lose what the person approved`, async () => {
    const { provider, succeeds } = host(name);
    assert.equal(await succeeds(readWrite), 1);
    provider.expireAccess();
    assert.equal(await succeeds(read), 0);
    // The access token is now for less. The refresh token is not.
    assert.equal(await succeeds(readWrite), 0);
  });

  for (const parameter of ["audience", "tenant"] as const) {
    test(`${name}: a token for one ${parameter} is not a token for another, and each is kept`, async () => {
      const { succeeds } = host(name);
      const one = { ...readWrite, [parameter]: "one" };
      const two = { ...read, [parameter]: "two" };
      assert.equal(await succeeds(one), 1);
      assert.equal(await succeeds(two), 1);
      assert.equal(await succeeds(read), 1, `no ${parameter} is not any`);
      assert.equal(await succeeds(one), 0);
      assert.equal(await succeeds(two), 0);
    });
  }

  test(`${name}: a token granted less than was asked never ends the run in success`, async () => {
    const { provider, run, succeeds } = host(name);
    provider.withheld = ["write"];
    const { status } = await run(readWrite);
    assert.equal(status.status, "failed");
    provider.withheld = [];
    assert.equal(await succeeds(readWrite), 1);
  });

  test(`${name}: a token stored with no record of its access covers no scope`, async () => {
    const { provider, vault, succeeds } = host(name);
    const none: Access = { scopes: [] };
    // The flow run without saying what for, as a host did before it asked.
    const deps = {
      runId: "earlier",
      adapters: accessAdapters(provider, none),
      journal: memoryJournal([]),
      vault,
    };
    const open = await advance(flow(name), deps);
    assert.ok(open.status === "awaiting");
    const done = await advance(flow(name), deps, {
      requestId: open.request.requestId,
      outcome: "approved",
      values: approval(
        provider,
        open.request.operator,
        none,
        name === "mcpAuthorization",
      ),
    });
    assert.equal(done.status, "success");
    assert.equal(await succeeds(read), 1);
  });
}

for (const name of ["oauthAuthorizationCode", "mcpAuthorization"] as const) {
  test(`${name}: a code approved for less scope is not spent on a request for more`, async () => {
    const { provider, run, succeeds } = host(name);
    provider.states = false;
    provider.exchangeDown = true;
    assert.equal((await run(read)).status.status, "failed");
    provider.exchangeDown = false;
    assert.equal(await succeeds(readWrite), 1);
  });

  test(`${name}: a code approved for the scope asked is spent with nobody asked`, async () => {
    const { provider, run, succeeds } = host(name);
    provider.exchangeDown = true;
    assert.equal((await run(readWrite)).status.status, "failed");
    provider.exchangeDown = false;
    assert.equal(await succeeds(read), 0);
  });
}

test("a probe that finds a token with less scope than was asked finds the fact absent", async () => {
  const { provider, run, holds } = host("oauthAuthorizationCode");
  // A token the host keeps elsewhere: only the probe knows of it.
  const elsewhere = provider.approve(read, false);
  const { accessToken } = provider.issue(elsewhere, elsewhere.access, read);
  const wired = (asked: Access) => {
    const adapters = accessAdapters(provider, asked);
    const probes = adapters.probes as Record<string, unknown>;
    return {
      ...adapters,
      probes: {
        ...probes,
        accessToken: async () => ({ held: true, value: accessToken }),
      },
    } as unknown as Adapters<Facts, Operators>;
  };
  const enough = await run(read, wired(read));
  assert.equal(enough.status.status, "success");
  assert.equal(enough.consents, 0);

  const more = await run(readWrite, wired(readWrite));
  assert.equal(more.status.status, "success", JSON.stringify(more.status));
  assert.equal(more.consents, 1);
  assert.ok(covers((await holds(readWrite))?.access ?? read, readWrite));
});

for (const [name, operator] of [
  ["oauthClientCredentials", "requestToken"],
  ["oauthTokenExchange", "exchange"],
] as const) {
  test(`${name}: more scope or another audience is requested, less is not`, async () => {
    const { provider, succeeds } = host(name);
    const requests = async (asked: Access): Promise<number> => {
      provider.calls.length = 0;
      assert.equal(await succeeds(asked), 0, "no person is involved");
      return provider.calls.filter((id) => id === operator).length;
    };
    assert.equal(await requests(read), 1);
    assert.equal(await requests(readWrite), 1);
    assert.equal(await requests(read), 0);
    assert.equal(await requests({ ...read, audience: "other" }), 1);
    assert.equal(await requests({ ...read, tenant: "other" }), 1);
    assert.equal(await requests(readWrite), 0);
  });
}

test("a flow whose credential has no scope, audience or tenant cannot be asked for one", () => {
  assert.throws(() => asking(flow("apiKey"), read), /api-key/);
});

test("what a flow is asked for changes none of its steps, and every property still holds", () => {
  for (const name of ["oauthAuthorizationCode", "oauthDevice"] as const) {
    const plain = flow(name);
    const { ceremony } = asking(plain, { ...readWrite, audience: "one" });
    assert.deepEqual(
      cooperate(ceremony, []).acts,
      (expected[name] as Row).fromNothing,
    );
    const result = check(ceremony, { invalidations: 1 });
    assert.equal(result.complete, true);
    assert.deepEqual(result.violations, []);
    assert.equal(result.states, check(plain, { invalidations: 1 }).states);
  }
});

/** What happens at the provider before a request, and while it runs. */
interface Moment {
  readonly asked: Access;
  readonly expire: boolean;
  readonly revoke: boolean;
  readonly refreshDown: boolean;
  readonly exchangeDown: boolean;
  readonly states: boolean;
}

/** One in four, so most requests meet a token that still works. */
const seldom = fc.integer({ min: 0, max: 3 }).map((n) => n === 3);

/** Names that would run together if a fact's identity were joined carelessly. */
const place = fc.option(
  fc.constantFrom("a", "b", "a b", "a&tenant=b", 'a","b', ""),
  { nil: undefined, freq: 2 },
);

const moment: fc.Arbitrary<Moment> = fc.record({
  asked: fc.record({
    scopes: fc.subarray(["read", "write", "read:org"]),
    // Mostly one audience and tenant, so that scopes decide.
    audience: fc.oneof(
      { weight: 3, arbitrary: fc.constant(undefined) },
      { weight: 1, arbitrary: place },
    ),
    tenant: fc.oneof(
      { weight: 3, arbitrary: fc.constant(undefined) },
      { weight: 1, arbitrary: place },
    ),
  }),
  expire: fc.boolean(),
  revoke: seldom,
  refreshDown: seldom,
  exchangeDown: seldom,
  states: fc.boolean(),
});

for (const name of consenting) {
  test(`${name}: over any history, the person is asked exactly when nothing held covers the request`, async () => {
    const reached = {
      first: 0,
      more: 0,
      enough: 0,
      less: 0,
      refreshedForLess: 0,
      elsewhere: 0,
    };
    await fc.assert(
      fc.asyncProperty(
        fc.array(moment, { minLength: 2, maxLength: 7 }),
        async (moments) => {
          const { provider, run, covered } = host(name);
          for (const now of moments) {
            const { asked } = now;
            if (now.expire) provider.expireAccess();
            if (now.revoke) provider.revokeRefresh();
            provider.refreshDown = now.refreshDown;
            provider.exchangeDown = now.exchangeDown;
            provider.states = now.states;

            const reachable = provider.reachable(asked);
            const possible = provider.possible(asked);
            const before = provider.grants.findLast((grant) =>
              sameSlot(grant.access, asked),
            );
            if (provider.grants.length === 0) reached.first += 1;
            else if (before === undefined) reached.elsewhere += 1;
            else if (!covers(before.access, asked)) reached.more += 1;
            else if (reachable) {
              reached.enough += 1;
              if (before.access.scopes.length > asked.scopes.length) {
                reached.less += 1;
                if (now.expire) reached.refreshedForLess += 1;
              }
            }

            // While codes cannot be exchanged, a run that needs one may fail.
            const mayFail = now.exchangeDown && !reachable;
            const { status, consents } = await run(asked);
            if (!mayFail) assert.equal(status.status, "success");
            if (status.status === "success")
              assert.ok(await covered(asked), "success with a lesser token");
            if (reachable) assert.equal(consents, 0, "asked for nothing new");
            else if (!possible) assert.equal(consents, 1, "nothing covers it");
            else assert.ok(consents <= 1);
          }
        },
      ),
      options,
    );
    for (const [reachedCase, count] of Object.entries(reached))
      assert.ok(count > 0, `no history reached "${reachedCase}"`);
  });
}
