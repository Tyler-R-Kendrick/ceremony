import assert from "node:assert/strict";
import test from "node:test";
import {
  check,
  compose,
  cooperate,
  derive,
  type Ceremony,
  type OutcomeDecl,
  type StandardSchema,
} from "../../src/kernel/index.js";
import { catalog } from "../../src/kernel/flows/catalog.js";
import { githubUserAccess } from "../../src/kernel/flows/github-app.js";

/** What a document says about a family, and the declaration has to say too. */
interface Documented {
  readonly goal: readonly string[];
  /**
   * Ways a step can end, as "operator.outcome" and what the ending means. A
   * declaration may have more. Each group names the document it comes from.
   */
  readonly endings: Readonly<Record<string, string>>;
  /** Steps that must not be repeated blindly after a lost reply. */
  readonly once: readonly string[];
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

interface Row {
  /** Facts the caller brings that no step of this family establishes. */
  readonly holding?: readonly string[];
  /** The steps from nothing but `holding` and what the host configures. */
  readonly fromNothing: readonly string[];
  readonly components: readonly string[];
  /** Why the family is not explored under unbounded faults, and the bound. */
  readonly bounded?: { readonly faultDepth: number; readonly why: string };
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
      why: "two discoveries, two ways to be a client, refresh and step-up reach about five million states under unbounded faults: a minute and gigabytes for each run of this file",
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
        Object.keys(documented.endings).map((ending) => {
          const [step, outcome] = ending.split(".") as [string, string];
          const found = ceremony.operators[step]?.outcomes[outcome];
          return [ending, found ? meaning(found) : "not declared"];
        }),
      ),
      documented.endings,
    );
    assert.deepEqual(
      documented.once.filter(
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

test("signing in and adding an authenticator compose by the session they share", () => {
  const both = compose(
    { id: "sign-in-and-enrol", title: "Enrol", goal: ["secondFactor"] },
    flow("passwordSignIn"),
    flow("totpEnrolment"),
  ) as unknown as Ceremony;
  assert.deepEqual(both.warnings, []);
  assert.deepEqual(cooperate(both, []).acts, [
    "enterPassword",
    "submitPassword",
    "finishSignIn",
    "startEnrolment",
    "addToAuthenticator",
    "confirmEnrolment",
  ]);
  const result = check(both, { invalidations: 1, faultDepth: 3 });
  assert.equal(result.complete, true);
  assert.deepEqual(result.violations, []);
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

test("GitHub user access holds for every combination of up to three faults", () => {
  const result = check(githubUserAccess as unknown as Ceremony, {
    invalidations: 2,
    faultDepth: 3,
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

test("two ways to a session compose into a fallback, and the composite still holds", () => {
  const either = compose(
    { id: "passkey-or-password", title: "Sign in", goal: ["session"] },
    catalog.passkey,
    catalog.passwordSignIn,
  ) as unknown as Ceremony;

  const run = cooperate(either, []);
  assert.deepEqual(run.acts, [
    "requestChallenge",
    "signChallenge",
    "verifyAssertion",
  ]);

  const result = check(either, { invalidations: 1, faultDepth: 3 });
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
