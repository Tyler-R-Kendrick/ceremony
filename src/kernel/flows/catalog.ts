/**
 * The auth families, each as facts and operators.
 *
 * These are models of the protocols, not adapters for a vendor: what has to
 * be true, what makes it true, and every way each step can end. A connector
 * binds a family to a provider by supplying adapters for its machine steps.
 * The families share fact names where they share meaning (`session`,
 * `accessToken`), so they compose into fallbacks by union.
 */
import {
  blocked,
  defineCeremony,
  established,
  fact,
  invalidates,
  of,
  operator,
  retry,
  terminal,
  unsure,
  type InterfaceField,
} from "../ceremony.js";
import { z } from "zod";

/** A value that has to be a non-empty string. */
const text = z.string().min(1);

/** Named form fields, each a string. */
const fields = z.record(z.string(), z.string());

const network = {
  rateLimited: retry("The provider asked the caller to slow down."),
  unavailable: retry("The provider did not answer."),
} as const;

const lostReply = {
  timedOut: unsure("The request was sent and no reply arrived."),
} as const;

const cancel = {
  id: "cancel",
  label: "Not now",
  outcome: "declined",
  emphasis: "secondary",
} as const;

/**
 * A secret the person already has: an API key, a personal access token, a
 * username and password for Basic. Collected privately, then proved by use.
 */
function suppliedCredential<const Id extends string>(spec: {
  readonly id: Id;
  readonly title: string;
  readonly ask: string;
  readonly fields: readonly InterfaceField[];
}) {
  return defineCeremony({
    id: spec.id,
    title: spec.title,
    facts: {
      entered: fact({
        description: "The person entered the secret.",
        value: of<Readonly<Record<string, string>>>(fields),
        volatile: true,
        secret: true,
      }),
      credential: fact({
        description: "Ceremony holds a secret the provider accepts.",
        value: of<Readonly<Record<string, string>>>(fields),
        volatile: true,
        observable: true,
        secret: true,
      }),
    },
    operators: {
      collect: operator({
        description: "Ask the person for the secret, in a private field.",
        establishes: ["entered"],
        actor: "human",
        idempotent: true,
        outcomes: {
          entered: established("The person submitted the secret."),
          declined: terminal("declined", "The person chose not to provide it."),
        },
        interface: {
          title: spec.title,
          body: spec.ask,
          fields: spec.fields,
          actions: [
            {
              id: "submit",
              label: "Connect",
              outcome: "entered",
              emphasis: "primary",
            },
            cancel,
          ],
        },
      }),
      verify: operator({
        description: "Make one harmless call with the secret.",
        establishes: ["credential"],
        requires: ["entered"],
        consumes: ["entered"],
        actor: "machine",
        idempotent: true,
        outcomes: {
          accepted: established("The provider accepted the secret."),
          rejected: invalidates(
            ["entered"],
            "The provider refused the secret.",
          ),
          ...network,
        },
      }),
    },
    goal: ["credential"],
  });
}

export const apiKey = suppliedCredential({
  id: "api-key",
  title: "Connect with an API key",
  ask: "Paste a key for this service. It is stored encrypted and never shown again.",
  fields: [{ name: "key", label: "API key", kind: "secret" }],
});

export const httpBasic = suppliedCredential({
  id: "http-basic",
  title: "Connect with a username and password",
  ask: "Enter the account this connection should use.",
  fields: [
    { name: "username", label: "Username", kind: "text" },
    { name: "password", label: "Password", kind: "secret" },
  ],
});

const oauthFacts = {
  client: fact({
    description: "Ceremony is registered as a client of the provider.",
    value: of<{ readonly clientId: string }>(z.object({ clientId: text })),
    observable: true,
    discoverable: true,
    volatile: true,
  }),
  refreshToken: fact({
    description: "Ceremony holds a refresh token.",
    value: of<string>(text),
    volatile: true,
    secret: true,
  }),
  accessToken: fact({
    description: "Ceremony holds an unexpired access token.",
    value: of<{ readonly token: string; readonly expiresAt: string }>(
      z.object({ token: text, expiresAt: z.iso.datetime({ offset: true }) }),
    ),
    volatile: true,
    observable: true,
    secret: true,
  }),
} as const;

const registerClient = operator({
  description: "Register a client with the provider's registration endpoint.",
  establishes: ["client"],
  actor: "machine",
  idempotent: false,
  outcomes: {
    registered: established("The provider issued a client id."),
    unsupported: blocked("The provider has no dynamic client registration."),
    ...network,
    ...lostReply,
  },
});

const refresh = operator({
  description: "Use the refresh token to get a new access token.",
  establishes: ["accessToken", "refreshToken"],
  requires: ["refreshToken", "client"],
  actor: "machine",
  idempotent: false,
  outcomes: {
    refreshed: established("The provider issued a new token pair."),
    refreshRejected: invalidates(
      ["refreshToken"],
      "The refresh token was revoked, expired or already rotated.",
    ),
    clientRejected: invalidates(
      ["client"],
      "The provider no longer knows the client.",
    ),
    ...network,
    ...lostReply,
  },
});

/** OAuth 2.0 authorization code with PKCE, refresh and optional registration. */
export const oauthAuthorizationCode = defineCeremony({
  id: "oauth-authorization-code",
  title: "Sign in with the provider (authorization code with PKCE)",
  facts: {
    ...oauthFacts,
    authorizationCode: fact({
      description: "The provider returned a one-time code with matching state.",
      value: of<{ readonly code: string; readonly verifier: string }>(
        z.object({ code: text, verifier: text }),
      ),
      requires: ["client"],
      volatile: true,
      secret: true,
    }),
  },
  operators: {
    registerClient,
    refresh,
    authorize: operator({
      description: "Hand the person to the provider's consent page.",
      establishes: ["authorizationCode"],
      requires: ["client"],
      actor: "human",
      idempotent: true,
      outcomes: {
        approved: established(
          "The provider sent the person back with a code and the expected state.",
        ),
        declined: terminal("declined", "The person refused the request."),
        stateMismatch: retry(
          "The return did not carry the state that was sent.",
        ),
        clientRejected: invalidates(
          ["client"],
          "The provider no longer knows the client.",
        ),
        abandoned: retry("The hand-off expired before the person came back."),
      },
      interface: {
        title: "Approve access",
        body: "The provider will ask you to sign in and approve what this connection may do.",
        actions: [
          {
            id: "continue",
            label: "Continue to the provider",
            outcome: "approved",
            emphasis: "primary",
            leavesPage: true,
          },
          cancel,
        ],
      },
    }),
    exchangeCode: operator({
      description: "Trade the code and verifier for tokens.",
      establishes: ["accessToken", "refreshToken"],
      requires: ["authorizationCode", "client"],
      consumes: ["authorizationCode"],
      actor: "machine",
      idempotent: false,
      outcomes: {
        exchanged: established("The provider issued the token pair."),
        codeRejected: invalidates(
          ["authorizationCode"],
          "The code had expired or was already used.",
        ),
        clientRejected: invalidates(
          ["client"],
          "The provider no longer knows the client.",
        ),
        ...network,
        ...lostReply,
      },
    }),
  },
  goal: ["accessToken"],
});

/** OAuth 2.0 device authorization grant: approve on another device. */
export const oauthDevice = defineCeremony({
  id: "oauth-device",
  title: "Sign in on another device",
  facts: {
    ...oauthFacts,
    deviceGrant: fact({
      description: "The provider issued a device code and a code to show.",
      value: of<{
        readonly userCode: string;
        readonly verificationUri: string;
      }>(z.object({ userCode: text, verificationUri: z.url() })),
      requires: ["client"],
      volatile: true,
      // Shown as the address and the code. RFC 8628 asks for both to be short
      // enough to type; it sets no limit, so a host refuses a longer pair.
      longest: 160,
    }),
  },
  operators: {
    registerClient,
    refresh,
    startDevice: operator({
      description: "Ask the provider for a device code.",
      establishes: ["deviceGrant"],
      requires: ["client"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        started: established("The provider issued a device code."),
        unsupported: blocked("The provider has no device authorization."),
        clientRejected: invalidates(
          ["client"],
          "The provider no longer knows the client.",
        ),
        ...network,
      },
    }),
    approveOnDevice: operator({
      description:
        "Show the code, wait for the approval, and collect the tokens.",
      establishes: ["accessToken", "refreshToken"],
      requires: ["deviceGrant"],
      actor: "human",
      idempotent: true,
      outcomes: {
        approved: established("The person approved and the tokens arrived."),
        declined: terminal("declined", "The person refused the request."),
        expired: invalidates(
          ["deviceGrant"],
          "The code expired before it was entered.",
        ),
      },
      interface: {
        title: "Enter this code on another device",
        body: "Open the address shown on any device and enter the code.",
        shows: ["deviceGrant"],
        actions: [
          {
            id: "done",
            label: "I've entered the code",
            outcome: "approved",
            emphasis: "primary",
          },
          cancel,
        ],
      },
    }),
  },
  goal: ["accessToken"],
});

/** OAuth 2.0 client credentials: no person involved. */
export const oauthClientCredentials = defineCeremony({
  id: "oauth-client-credentials",
  title: "Authenticate as the application",
  facts: {
    clientSecret: fact({
      description: "The host configured a client id and secret.",
      value: of<{ readonly clientId: string; readonly clientSecret: string }>(
        z.object({ clientId: text, clientSecret: text }),
      ),
      observable: true,
      discoverable: true,
      volatile: true,
      secret: true,
      given: true,
    }),
    accessToken: oauthFacts.accessToken,
  },
  operators: {
    requestToken: operator({
      description: "Ask the token endpoint for a token as the client.",
      establishes: ["accessToken"],
      requires: ["clientSecret"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        issued: established("The provider issued a token."),
        clientRejected: invalidates(
          ["clientSecret"],
          "The provider refused the client's secret.",
        ),
        ...network,
      },
    }),
  },
  goal: ["accessToken"],
});

/** RFC 8693 token exchange: trade a token for one aimed at another audience. */
export const oauthTokenExchange = defineCeremony({
  id: "oauth-token-exchange",
  title: "Exchange a token for another audience",
  facts: {
    subjectToken: fact({
      description: "The caller presented a token to act on behalf of.",
      value: of<string>(text),
      observable: true,
      discoverable: true,
      volatile: true,
      secret: true,
      given: true,
    }),
    accessToken: oauthFacts.accessToken,
  },
  operators: {
    exchange: operator({
      description: "Ask the token endpoint to exchange the subject token.",
      establishes: ["accessToken"],
      requires: ["subjectToken"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        exchanged: established("The provider issued a token for the audience."),
        subjectRejected: invalidates(
          ["subjectToken"],
          "The subject token was expired or not acceptable.",
        ),
        notAllowed: terminal(
          "not-permitted",
          "Policy does not allow this exchange.",
        ),
        ...network,
      },
    }),
  },
  goal: ["accessToken"],
});

const sessionFact = fact({
  description: "The provider recognises a signed-in session.",
  value: of<{ readonly sessionId: string }>(z.object({ sessionId: text })),
  volatile: true,
  observable: true,
  secret: true,
});

/**
 * Password sign-in with a second factor when the provider asks for one. The
 * provider decides whether a code is needed, so the short path is tried first
 * and the code is asked for only when the provider blocks it.
 */
export const passwordSignIn = defineCeremony({
  id: "password-sign-in",
  title: "Sign in with a password",
  facts: {
    password: fact({
      description: "The person entered their identifier and password.",
      value: of<{ readonly identifier: string; readonly password: string }>(
        z.object({ identifier: text, password: text }),
      ),
      volatile: true,
      secret: true,
    }),
    primary: fact({
      description: "The provider accepted the password for this attempt.",
      value: of<{ readonly attempt: string }>(z.object({ attempt: text })),
      volatile: true,
      secret: true,
    }),
    oneTimeCode: fact({
      description: "The person entered a code from their second factor.",
      value: of<string>(text),
      requires: ["primary"],
      volatile: true,
      secret: true,
    }),
    session: sessionFact,
  },
  operators: {
    enterPassword: operator({
      description: "Ask for the identifier and password.",
      establishes: ["password"],
      actor: "human",
      idempotent: true,
      outcomes: {
        entered: established("The person submitted the form."),
        declined: terminal("declined", "The person chose not to sign in."),
      },
      interface: {
        title: "Sign in",
        body: "Use the account this connection should act as.",
        fields: [
          { name: "identifier", label: "Email or username", kind: "text" },
          { name: "password", label: "Password", kind: "secret" },
        ],
        actions: [
          {
            id: "submit",
            label: "Sign in",
            outcome: "entered",
            emphasis: "primary",
          },
          cancel,
        ],
      },
    }),
    submitPassword: operator({
      description: "Send the identifier and password.",
      establishes: ["primary"],
      requires: ["password"],
      consumes: ["password"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        accepted: established("The provider accepted the password."),
        rejected: invalidates(["password"], "The password was not accepted."),
        lockedOut: terminal(
          "locked-out",
          "The provider locked the account against further attempts.",
        ),
        ...network,
      },
    }),
    finishSignIn: operator({
      description: "Complete the sign-in when no second factor is asked for.",
      establishes: ["session"],
      requires: ["primary"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        signedIn: established("The provider opened a session."),
        secondFactorRequired: blocked("The provider wants a second factor."),
        attemptExpired: invalidates(
          ["primary"],
          "The sign-in attempt expired.",
        ),
        ...network,
      },
    }),
    enterOneTimeCode: operator({
      description: "Ask for the code from the second factor.",
      establishes: ["oneTimeCode"],
      requires: ["primary"],
      actor: "human",
      idempotent: true,
      outcomes: {
        entered: established("The person submitted a code."),
        declined: terminal("declined", "The person chose not to continue."),
        attemptExpired: invalidates(
          ["primary"],
          "The sign-in attempt expired.",
        ),
      },
      interface: {
        title: "Enter your code",
        body: "Open your authenticator and enter the current code.",
        fields: [{ name: "code", label: "Code", kind: "text" }],
        actions: [
          {
            id: "submit",
            label: "Verify",
            outcome: "entered",
            emphasis: "primary",
          },
          cancel,
        ],
      },
    }),
    verifyOneTimeCode: operator({
      description: "Send the code to finish the sign-in.",
      establishes: ["session"],
      requires: ["oneTimeCode", "primary"],
      consumes: ["oneTimeCode"],
      actor: "machine",
      idempotent: true,
      cost: 2,
      outcomes: {
        signedIn: established("The provider opened a session."),
        codeRejected: invalidates(
          ["oneTimeCode"],
          "The code was not accepted.",
        ),
        attemptExpired: invalidates(
          ["primary"],
          "The sign-in attempt expired.",
        ),
        ...network,
      },
    }),
  },
  goal: ["session"],
});

/** A link or code sent to an address the person controls. */
export const magicLink = defineCeremony({
  id: "magic-link",
  title: "Sign in with a link sent by email",
  facts: {
    address: fact({
      description: "The person said where to send the link.",
      value: of<string>(text),
      // The longest address SMTP can deliver to (RFC 5321).
      longest: 254,
    }),
    linkToken: fact({
      description: "The person opened the link and its one-time token arrived.",
      value: of<string>(text),
      requires: ["address"],
      volatile: true,
      secret: true,
    }),
    session: sessionFact,
  },
  operators: {
    askAddress: operator({
      description: "Ask for the address.",
      establishes: ["address"],
      actor: "human",
      idempotent: true,
      outcomes: {
        entered: established("The person gave an address."),
        declined: terminal("declined", "The person chose not to sign in."),
      },
      interface: {
        title: "Sign in by email",
        body: "We send a link that signs you in. Nothing to remember.",
        fields: [{ name: "address", label: "Email", kind: "text" }],
        actions: [
          {
            id: "send",
            label: "Send link",
            outcome: "entered",
            emphasis: "primary",
          },
          cancel,
        ],
      },
    }),
    followLink: operator({
      description: "Send the link and wait for the person to open it.",
      establishes: ["linkToken"],
      requires: ["address"],
      actor: "human",
      idempotent: true,
      outcomes: {
        opened: established("The person opened the link."),
        declined: terminal("declined", "The person chose not to continue."),
        notDelivered: blocked("The provider could not send to that address."),
        expired: retry("The link expired before it was opened."),
      },
      interface: {
        title: "Check your email",
        body: "Open the link we sent. This page continues on its own.",
        shows: ["address"],
        actions: [
          {
            id: "opened",
            label: "I opened the link",
            outcome: "opened",
            emphasis: "primary",
          },
          {
            id: "resend",
            label: "Send it again",
            outcome: "expired",
            emphasis: "secondary",
          },
          cancel,
        ],
      },
    }),
    redeemLink: operator({
      description: "Trade the link's token for a session.",
      establishes: ["session"],
      requires: ["linkToken"],
      consumes: ["linkToken"],
      actor: "machine",
      idempotent: false,
      outcomes: {
        signedIn: established("The provider opened a session."),
        tokenRejected: invalidates(
          ["linkToken"],
          "The token had expired or was already used.",
        ),
        ...network,
        ...lostReply,
      },
    }),
  },
  goal: ["session"],
});

/** WebAuthn: the device proves possession of a key. */
export const passkey = defineCeremony({
  id: "passkey",
  title: "Sign in with a passkey",
  facts: {
    challenge: fact({
      description: "The provider issued a challenge to sign.",
      value: of<string>(text),
      volatile: true,
    }),
    assertion: fact({
      description: "The person's device signed the challenge.",
      value: of<string>(text),
      requires: ["challenge"],
      volatile: true,
      secret: true,
    }),
    session: sessionFact,
  },
  operators: {
    requestChallenge: operator({
      description: "Ask the provider for a challenge.",
      establishes: ["challenge"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        issued: established("The provider issued a challenge."),
        unsupported: blocked("The provider does not offer passkeys."),
        ...network,
      },
    }),
    signChallenge: operator({
      description: "Ask the device to sign the challenge.",
      establishes: ["assertion"],
      requires: ["challenge"],
      actor: "human",
      idempotent: true,
      outcomes: {
        signed: established("The device signed the challenge."),
        declined: terminal("declined", "The person dismissed the prompt."),
        noAuthenticator: blocked("This device has no passkey for the account."),
        challengeExpired: invalidates(["challenge"], "The challenge expired."),
      },
      interface: {
        title: "Use your passkey",
        body: "Your device will ask for your fingerprint, face or screen lock.",
        actions: [
          {
            id: "use",
            label: "Use passkey",
            outcome: "signed",
            emphasis: "primary",
          },
          {
            id: "none",
            label: "I don't have one here",
            outcome: "noAuthenticator",
            emphasis: "secondary",
          },
          cancel,
        ],
      },
    }),
    verifyAssertion: operator({
      description: "Send the signed challenge.",
      establishes: ["session"],
      requires: ["assertion"],
      consumes: ["assertion"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        signedIn: established("The provider opened a session."),
        assertionRejected: invalidates(
          ["assertion"],
          "The signature was not accepted.",
        ),
        challengeExpired: invalidates(["challenge"], "The challenge expired."),
        ...network,
      },
    }),
  },
  goal: ["session"],
});

/** SAML 2.0 web SSO: the identity provider posts back a signed assertion. */
export const federatedSignIn = defineCeremony({
  id: "federated-sign-in",
  title: "Sign in through your identity provider",
  facts: {
    trust: fact({
      description: "The host configured the identity provider's metadata.",
      value: of<{ readonly issuer: string }>(z.object({ issuer: text })),
      observable: true,
      discoverable: true,
      given: true,
    }),
    assertion: fact({
      description: "The identity provider returned a signed assertion.",
      value: of<string>(text),
      requires: ["trust"],
      volatile: true,
      secret: true,
    }),
    session: sessionFact,
  },
  operators: {
    signInAtProvider: operator({
      description: "Hand the person to the identity provider.",
      establishes: ["assertion"],
      requires: ["trust"],
      actor: "human",
      idempotent: true,
      outcomes: {
        returned: established("The provider sent the person back signed in."),
        declined: terminal("declined", "The person chose not to sign in."),
        notAssigned: terminal(
          "not-permitted",
          "The provider says this person may not use the application.",
        ),
        abandoned: retry("The hand-off expired before the person came back."),
      },
      interface: {
        title: "Sign in with your organization",
        body: "You will sign in where you normally do and come straight back.",
        actions: [
          {
            id: "continue",
            label: "Continue",
            outcome: "returned",
            emphasis: "primary",
            leavesPage: true,
          },
          cancel,
        ],
      },
    }),
    validateAssertion: operator({
      description:
        "Check the signature, audience, time window and replay cache.",
      establishes: ["session"],
      requires: ["assertion", "trust"],
      consumes: ["assertion"],
      actor: "machine",
      idempotent: false,
      outcomes: {
        valid: established("The assertion is valid and a session is open."),
        replayedOrExpired: invalidates(
          ["assertion"],
          "The assertion was already used or outside its time window.",
        ),
        untrusted: terminal(
          "identity-rejected",
          "The assertion is not signed by the configured provider.",
        ),
        ...network,
        ...lostReply,
      },
    }),
  },
  goal: ["session"],
});

/** Mutual TLS: the certificate is configuration, the handshake is the proof. */
export const mutualTls = defineCeremony({
  id: "mutual-tls",
  title: "Authenticate with a client certificate",
  facts: {
    certificate: fact({
      description: "The host configured a client certificate and key.",
      value: of<{ readonly fingerprint: string }>(
        z.object({ fingerprint: text }),
      ),
      observable: true,
      discoverable: true,
      volatile: true,
      secret: true,
      given: true,
    }),
    channel: fact({
      description: "The provider accepted the certificate on a connection.",
      value: of<true>(z.literal(true)),
      requires: ["certificate"],
      volatile: true,
      observable: true,
    }),
  },
  operators: {
    handshake: operator({
      description: "Open a connection presenting the certificate.",
      establishes: ["channel"],
      requires: ["certificate"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        accepted: established("The provider accepted the certificate."),
        certificateRejected: invalidates(
          ["certificate"],
          "The certificate was expired, revoked or unknown.",
        ),
        ...network,
      },
    }),
  },
  goal: ["channel"],
});

/** Ways an authorization or token endpoint refuses that no retry can mend. */
const requestRejected = terminal(
  "request-rejected",
  "The provider refused the request itself: its scope, response type or grant type.",
);

const registrationRejected = blocked(
  "The provider refused the client's metadata, such as its redirect address.",
);

/**
 * OpenID Connect sign-in: authorization code with PKCE and a nonce, ended by
 * validating the ID token (OpenID Connect Core 1.0, section 3.1). The access
 * token that comes with the ID token is not kept: this family signs a person
 * in and calls nothing as them.
 */
export const openidConnect = defineCeremony({
  id: "openid-connect",
  title: "Sign in with OpenID Connect",
  facts: {
    issuerMetadata: fact({
      description:
        "Ceremony holds the metadata the configured issuer publishes, and its issuer value is that issuer.",
      value: of<{
        readonly issuer: string;
        readonly authorizationEndpoint: string;
        readonly tokenEndpoint: string;
        readonly jwksUri: string;
        /** Absent when the issuer registers no clients. */
        readonly registrationEndpoint?: string | undefined;
      }>(
        z.object({
          issuer: z.url(),
          authorizationEndpoint: z.url(),
          tokenEndpoint: z.url(),
          jwksUri: z.url(),
          registrationEndpoint: z.url().optional(),
        }),
      ),
    }),
    client: oauthFacts.client,
    authorizationCode: fact({
      description: "The provider returned a one-time code with matching state.",
      value: of<{
        readonly code: string;
        readonly verifier: string;
        readonly nonce: string;
      }>(z.object({ code: text, verifier: text, nonce: text })),
      requires: ["client"],
      volatile: true,
      secret: true,
    }),
    // The validation compares the token's audience with the client id, which the
    // issuer can assign during the run, so the id is kept with the token.
    idToken: fact({
      description:
        "The token endpoint returned an ID token, kept with the client id and the nonce that were sent.",
      value: of<{
        readonly token: string;
        readonly nonce: string;
        readonly clientId: string;
      }>(z.object({ token: text, nonce: text, clientId: text })),
      volatile: true,
      secret: true,
    }),
    session: sessionFact,
  },
  operators: {
    discoverIssuer: operator({
      description: "Read the issuer's published configuration.",
      establishes: ["issuerMetadata"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        discovered: established("The issuer published a usable configuration."),
        unsupported: blocked("The issuer publishes no OpenID configuration."),
        issuerMismatch: terminal(
          "identity-rejected",
          "The configuration names a different issuer from the one asked.",
        ),
        ...network,
      },
    }),
    registerClient: operator({
      description: "Register a client with the issuer's registration endpoint.",
      establishes: ["client"],
      requires: ["issuerMetadata"],
      actor: "machine",
      idempotent: false,
      outcomes: {
        registered: established("The provider issued a client id."),
        unsupported: blocked(
          "The provider has no dynamic client registration.",
        ),
        registrationRejected,
        ...network,
        ...lostReply,
      },
    }),
    authenticate: operator({
      description:
        "Hand the person to the provider to sign in, with a fresh state and nonce.",
      establishes: ["authorizationCode"],
      requires: ["issuerMetadata", "client"],
      actor: "human",
      idempotent: true,
      outcomes: {
        returned: established(
          "The provider sent the person back with a code and the expected state.",
        ),
        declined: terminal("declined", "The person refused to sign in."),
        accountSelectionRequired: retry(
          "The provider needs the person to choose which account to use.",
        ),
        interactionRequired: retry(
          "The provider needs the person to sign in, consent or act on its page.",
        ),
        stateMismatch: retry(
          "The return did not carry the state that was sent.",
        ),
        issuerMismatch: terminal(
          "identity-rejected",
          "The return names a different issuer from the one asked.",
        ),
        clientRejected: invalidates(
          ["client"],
          "The provider no longer knows the client.",
        ),
        requestRejected,
        abandoned: retry("The hand-off expired before the person came back."),
        unavailable: retry("The provider could not handle the request now."),
      },
      interface: {
        title: "Sign in with the provider",
        body: "You will sign in on the provider's page and come straight back.",
        actions: [
          {
            id: "continue",
            label: "Continue to the provider",
            outcome: "returned",
            emphasis: "primary",
            leavesPage: true,
          },
          cancel,
        ],
      },
    }),
    exchangeCode: operator({
      description: "Trade the code and verifier for an ID token.",
      establishes: ["idToken"],
      requires: ["authorizationCode", "client", "issuerMetadata"],
      consumes: ["authorizationCode"],
      actor: "machine",
      idempotent: false,
      outcomes: {
        exchanged: established("The provider issued an ID token."),
        codeRejected: invalidates(
          ["authorizationCode"],
          "The code had expired or was already used.",
        ),
        clientRejected: invalidates(
          ["client"],
          "The provider no longer knows the client.",
        ),
        requestRejected,
        ...network,
        ...lostReply,
      },
    }),
    validateIdToken: operator({
      description:
        "Check the ID token's issuer, audience, signature, times and nonce, and open a session for its subject.",
      establishes: ["session"],
      requires: ["idToken", "issuerMetadata"],
      consumes: ["idToken"],
      actor: "machine",
      // The host keys the session by the token's nonce.
      idempotent: true,
      outcomes: {
        valid: established("The ID token is valid and a session is open."),
        issuerMismatch: terminal(
          "identity-rejected",
          "The token was issued by another party.",
        ),
        audienceMismatch: terminal(
          "identity-rejected",
          "The token was issued for another client, or names one as its authorized party.",
        ),
        signatureInvalid: terminal(
          "identity-rejected",
          "No key the issuer publishes now verifies the token, or its algorithm is not the agreed one.",
        ),
        nonceMismatch: invalidates(
          ["idToken"],
          "The token does not carry the nonce that was sent.",
        ),
        expired: invalidates(
          ["idToken"],
          "The token has expired or was issued too long ago.",
        ),
        signedInTooLongAgo: invalidates(
          ["idToken"],
          "The person last signed in longer ago than was asked for.",
        ),
        signInTooWeak: invalidates(
          ["idToken"],
          "The person did not sign in the way that was asked for.",
        ),
        ...network,
      },
    }),
  },
  goal: ["session"],
});

const authMdFacts = {
  claimToken: fact({
    description:
      "Ceremony holds the token that can claim an unexpired agent registration.",
    value: of<string>(text),
    volatile: true,
    secret: true,
  }),
  identityAssertion: fact({
    description:
      "Ceremony holds the assertion the service signed for the registration before any claim.",
    value: of<string>(text),
    requires: ["claimToken"],
    volatile: true,
    secret: true,
  }),
} as const;

const registerAgent = operator({
  description: "Register with the service's agent identity endpoint.",
  establishes: ["claimToken", "identityAssertion"],
  actor: "machine",
  idempotent: false,
  outcomes: {
    registered: established(
      "The service created a registration and signed an assertion for it.",
    ),
    unsupported: blocked("The service takes no anonymous registration."),
    ...network,
    ...lostReply,
  },
});

/** An access token issued for an auth.md assertion. */
const authMdAccess = (description: string) =>
  fact({
    description,
    value: of<{ readonly token: string; readonly expiresAt: string }>(
      z.object({ token: text, expiresAt: z.iso.datetime({ offset: true }) }),
    ),
    volatile: true,
    observable: true,
    secret: true,
  });

/**
 * auth.md anonymous start: the agent registers itself and trades the signed
 * assertion for access. There is no refresh token; the same assertion is
 * exchanged again until it expires.
 */
export const authMdAnonymous = defineCeremony({
  id: "auth-md-anonymous",
  title: "Start without an account",
  facts: {
    ...authMdFacts,
    anonymousAccess: authMdAccess(
      "Ceremony holds an unexpired token with the scopes of an unclaimed registration.",
    ),
  },
  operators: {
    registerAgent,
    exchangeAssertion: operator({
      description: "Trade the assertion for an access token.",
      establishes: ["anonymousAccess"],
      requires: ["identityAssertion"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        issued: established("The service issued an access token."),
        assertionRejected: invalidates(
          ["identityAssertion"],
          "The assertion expired, or its registration is gone.",
        ),
        ...network,
      },
    }),
  },
  goal: ["anonymousAccess"],
});

/**
 * auth.md claim: a person binds an anonymous registration to their account.
 * The service polls by claim token, so a repeated approval step returns new
 * tokens for a registration that this run has already claimed.
 */
export const authMdClaim = defineCeremony({
  id: "auth-md-claim",
  title: "Claim what the agent started",
  facts: {
    ...authMdFacts,
    email: fact({
      description: "The person said which account will claim the registration.",
      value: of<string>(z.email()),
    }),
    claimAttempt: fact({
      description: "The service issued a code to show and an address to open.",
      value: of<{
        readonly userCode: string;
        readonly verificationUri: string;
      }>(z.object({ userCode: text, verificationUri: z.url() })),
      requires: ["claimToken", "email"],
      volatile: true,
      // The address carries a claim attempt token in its query. auth.md sets
      // no limit, so a host refuses a longer pair.
      longest: 240,
    }),
    claimedAssertion: fact({
      description:
        "Ceremony holds the assertion the service signed after the claim.",
      value: of<string>(text),
      volatile: true,
      secret: true,
    }),
    claimedAccess: authMdAccess(
      "Ceremony holds an unexpired token with the scopes of a claimed registration.",
    ),
  },
  operators: {
    registerAgent,
    askEmail: operator({
      description: "Ask which account will claim the registration.",
      establishes: ["email"],
      actor: "human",
      idempotent: true,
      outcomes: {
        entered: established("The person gave an address."),
        declined: terminal("declined", "The person chose not to claim it."),
      },
      interface: {
        title: "Keep this in your account",
        body: "Enter the email of the account that should own it. Only that account can approve.",
        fields: [{ name: "email", label: "Email", kind: "text" }],
        actions: [
          {
            id: "submit",
            label: "Continue",
            outcome: "entered",
            emphasis: "primary",
          },
          cancel,
        ],
      },
    }),
    startClaim: operator({
      description: "Ask the service for a code to claim the registration with.",
      establishes: ["claimAttempt"],
      requires: ["claimToken", "email"],
      actor: "machine",
      // A new attempt replaces the last one.
      idempotent: true,
      outcomes: {
        started: established("The service issued a code and an address."),
        claimExpired: invalidates(
          ["claimToken"],
          "The registration expired, or the service does not know the claim token.",
        ),
        alreadyClaimed: terminal(
          "already-claimed",
          "The registration is claimed, or another claim is in progress.",
        ),
        ...network,
      },
    }),
    approveClaim: operator({
      description:
        "Show the code, wait for the approval, and collect the tokens.",
      establishes: ["claimedAssertion", "claimedAccess"],
      requires: ["claimAttempt"],
      actor: "human",
      idempotent: true,
      outcomes: {
        approved: established(
          "The person approved and the claimed tokens arrived.",
        ),
        declined: terminal("declined", "The person chose not to claim it."),
        codeExpired: invalidates(
          ["claimAttempt"],
          "The code expired before it was entered.",
        ),
        claimExpired: invalidates(
          ["claimToken"],
          "The registration expired before it was claimed.",
        ),
      },
      interface: {
        title: "Approve in your account",
        body: "Open the address shown, sign in, and enter the code there.",
        shows: ["claimAttempt"],
        actions: [
          {
            id: "done",
            label: "I've entered the code",
            outcome: "approved",
            emphasis: "primary",
          },
          cancel,
        ],
      },
    }),
    exchangeClaimedAssertion: operator({
      description: "Trade the claimed assertion for a new access token.",
      establishes: ["claimedAccess"],
      requires: ["claimedAssertion"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        issued: established("The service issued an access token."),
        assertionRejected: invalidates(
          ["claimedAssertion"],
          "The assertion expired, or its registration was revoked.",
        ),
        ...network,
      },
    }),
  },
  goal: ["claimedAccess"],
});

/** A new account at the provider, confirmed by a code sent to the person. */
export const accountRegistration = defineCeremony({
  id: "account-registration",
  title: "Create an account",
  facts: {
    details: fact({
      description: "The person entered the details of the new account.",
      value: of<{ readonly address: string; readonly password: string }>(
        z.object({ address: text, password: text }),
      ),
      volatile: true,
      secret: true,
    }),
    pendingAccount: fact({
      description:
        "The provider created the account and waits for its address to be confirmed.",
      value: of<{ readonly registrationId: string }>(
        z.object({ registrationId: text }),
      ),
      volatile: true,
    }),
    confirmationCode: fact({
      description: "The person entered the code the provider sent.",
      value: of<string>(text),
      requires: ["pendingAccount"],
      volatile: true,
      secret: true,
    }),
    account: fact({
      description: "The provider has a confirmed account for the person.",
      value: of<{ readonly accountId: string }>(z.object({ accountId: text })),
      volatile: true,
      observable: true,
    }),
  },
  operators: {
    enterDetails: operator({
      description: "Ask for the details of the new account.",
      establishes: ["details"],
      actor: "human",
      idempotent: true,
      outcomes: {
        entered: established("The person submitted the form."),
        declined: terminal(
          "declined",
          "The person chose not to create an account.",
        ),
      },
      interface: {
        title: "Create your account",
        body: "The provider will send a code to this address to confirm it.",
        fields: [
          { name: "address", label: "Email", kind: "text" },
          { name: "password", label: "New password", kind: "secret" },
        ],
        actions: [
          {
            id: "submit",
            label: "Create account",
            outcome: "entered",
            emphasis: "primary",
          },
          cancel,
        ],
      },
    }),
    createAccount: operator({
      description: "Send the details to the provider's registration.",
      establishes: ["pendingAccount"],
      requires: ["details"],
      consumes: ["details"],
      actor: "machine",
      idempotent: false,
      outcomes: {
        created: established(
          "The provider created the account and sent a code.",
        ),
        detailsRejected: invalidates(
          ["details"],
          "The provider refused the address or the password.",
        ),
        accountExists: terminal(
          "account-exists",
          "An account already uses this address.",
        ),
        humanChallenge: terminal(
          "human-challenge",
          "The provider asks for proof that a person is registering.",
        ),
        registrationClosed: terminal(
          "not-permitted",
          "The provider does not let this person register.",
        ),
        consentRequired: terminal(
          "consent-required",
          "The provider has terms that only the person can accept.",
        ),
        choiceRequired: terminal(
          "choice-required",
          "The provider asks for a choice, such as a region, that only the person can make.",
        ),
        ...network,
        ...lostReply,
      },
    }),
    enterConfirmationCode: operator({
      description: "Ask for the code the provider sent.",
      establishes: ["confirmationCode"],
      requires: ["pendingAccount"],
      actor: "human",
      idempotent: true,
      outcomes: {
        entered: established("The person submitted a code."),
        declined: terminal("declined", "The person chose not to continue."),
        resent: retry("The person asked for another code."),
        notDelivered: blocked("The provider could not send to that address."),
        registrationExpired: invalidates(
          ["pendingAccount"],
          "The registration expired before it was confirmed.",
        ),
      },
      interface: {
        title: "Confirm your address",
        body: "Enter the code the provider sent you.",
        fields: [{ name: "code", label: "Code", kind: "text" }],
        actions: [
          {
            id: "submit",
            label: "Confirm",
            outcome: "entered",
            emphasis: "primary",
          },
          {
            id: "resend",
            label: "Send another code",
            outcome: "resent",
            emphasis: "secondary",
          },
          cancel,
        ],
      },
    }),
    confirmAddress: operator({
      description: "Send the code to finish the registration.",
      establishes: ["account"],
      requires: ["confirmationCode", "pendingAccount"],
      consumes: ["confirmationCode"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        confirmed: established("The provider confirmed the account."),
        codeRejected: invalidates(
          ["confirmationCode"],
          "The code was wrong, expired or replaced by a newer one.",
        ),
        registrationExpired: invalidates(
          ["pendingAccount"],
          "The registration expired before it was confirmed.",
        ),
        ...network,
      },
    }),
  },
  goal: ["account"],
});

/**
 * A time-based one-time password authenticator (RFC 6238) added to the account
 * of a signed-in person. Composed with a family that establishes `session`, it
 * signs the person in first.
 */
export const totpEnrolment = defineCeremony({
  id: "totp-enrolment",
  title: "Add an authenticator",
  facts: {
    session: sessionFact,
    sharedSecret: fact({
      description:
        "The provider issued a key for a new authenticator that is not active yet.",
      value: of<{ readonly enrolmentId: string; readonly key: string }>(
        z.object({ enrolmentId: text, key: text }),
      ),
      // Another session can belong to another account, and the key is for one.
      requires: ["session"],
      volatile: true,
      secret: true,
    }),
    enrolmentCode: fact({
      description: "The person entered a code their authenticator made.",
      value: of<string>(text),
      requires: ["sharedSecret"],
      volatile: true,
      secret: true,
    }),
    secondFactor: fact({
      description:
        "The provider asks this account for codes from the authenticator.",
      value: of<{ readonly factorId: string }>(z.object({ factorId: text })),
      volatile: true,
      observable: true,
    }),
  },
  operators: {
    startEnrolment: operator({
      description: "Ask the provider for a key for a new authenticator.",
      establishes: ["sharedSecret"],
      requires: ["session"],
      actor: "machine",
      idempotent: false,
      outcomes: {
        started: established("The provider issued a key."),
        unsupported: blocked("The provider does not offer authenticators."),
        alreadyEnrolled: terminal(
          "already-enrolled",
          "The account already has an authenticator.",
        ),
        sessionExpired: invalidates(["session"], "The session ended."),
        ...network,
        ...lostReply,
      },
    }),
    addToAuthenticator: operator({
      description:
        "Have the person add the key to their authenticator and enter a code from it.",
      establishes: ["enrolmentCode"],
      requires: ["sharedSecret"],
      actor: "human",
      idempotent: true,
      outcomes: {
        entered: established("The person submitted a code."),
        declined: terminal(
          "declined",
          "The person chose not to add an authenticator.",
        ),
        enrolmentExpired: invalidates(
          ["sharedSecret"],
          "The key expired before it was confirmed.",
        ),
      },
      // The key is secret, so `shows` cannot name it. The host draws it beside
      // this interface, where only the person sees it.
      interface: {
        title: "Add your authenticator",
        body: "Add the key to your authenticator app, then enter the code the app shows.",
        fields: [{ name: "code", label: "Code", kind: "text" }],
        actions: [
          {
            id: "submit",
            label: "Verify",
            outcome: "entered",
            emphasis: "primary",
          },
          cancel,
        ],
      },
    }),
    confirmEnrolment: operator({
      description: "Send the code to make the authenticator active.",
      establishes: ["secondFactor"],
      requires: ["enrolmentCode", "sharedSecret", "session"],
      consumes: ["enrolmentCode"],
      actor: "machine",
      // The provider accepts a code once (RFC 6238, section 5.2).
      idempotent: false,
      outcomes: {
        active: established("The provider made the authenticator active."),
        codeRejected: invalidates(
          ["enrolmentCode"],
          "The code was wrong, outside its time window or already used.",
        ),
        lockedOut: terminal(
          "locked-out",
          "The provider refuses more codes after too many wrong ones.",
        ),
        enrolmentExpired: invalidates(
          ["sharedSecret"],
          "The key expired before it was confirmed.",
        ),
        sessionExpired: invalidates(["session"], "The session ended."),
        ...network,
        ...lostReply,
      },
    }),
  },
  goal: ["secondFactor"],
});

const resourceRejected = terminal(
  "resource-rejected",
  "The authorization server does not issue tokens for this resource.",
);

/**
 * MCP authorization over HTTP, protocol revision 2026-07-28: discovery from
 * the server, OAuth with PKCE bound to that server, and a call that proves the
 * token.
 *
 * Two discoveries, two ways to be a client, refresh and step-up reach close to
 * two million states under unbounded faults: too many for every test run, so
 * the tests check it to a fault depth of four.
 *
 * It leaves out two things. A server can move to another authorization server:
 * the metadata is read once and kept, so a host that sees it change drops the
 * metadata and the client, which belongs to one issuer, before it runs again.
 * And an authorization server can issue no refresh token: the exchange needs
 * both tokens, as it does in `oauthAuthorizationCode`.
 */
export const mcpAuthorization = defineCeremony({
  id: "mcp-authorization",
  title: "Connect to an MCP server",
  facts: {
    resourceMetadata: fact({
      description:
        "Ceremony holds the metadata the MCP server publishes about itself, and it names that server.",
      value: of<{
        readonly resource: string;
        readonly authorizationServer: string;
      }>(z.object({ resource: z.url(), authorizationServer: z.url() })),
    }),
    serverMetadata: fact({
      description:
        "Ceremony holds the authorization server's metadata, its issuer matches, and it offers S256 PKCE.",
      value: of<{
        readonly issuer: string;
        readonly authorizationEndpoint: string;
        readonly tokenEndpoint: string;
        /** Absent when the server registers no clients. */
        readonly registrationEndpoint?: string | undefined;
        /** The server takes a metadata document's address as a client id. */
        readonly clientIdMetadataDocumentSupported: boolean;
        /** The server promises to name itself in its response (RFC 9207). */
        readonly issuerInResponse: boolean;
      }>(
        z.object({
          issuer: z.url(),
          authorizationEndpoint: z.url(),
          tokenEndpoint: z.url(),
          registrationEndpoint: z.url().optional(),
          clientIdMetadataDocumentSupported: z.boolean(),
          issuerInResponse: z.boolean(),
        }),
      ),
      requires: ["resourceMetadata"],
    }),
    client: oauthFacts.client,
    grant: fact({
      description:
        "The person approved the scopes this connection needs at this server.",
      // A server that names no scopes is asked for none.
      value: of<{
        readonly resource: string;
        readonly scope?: string | undefined;
      }>(z.object({ resource: z.url(), scope: text.optional() })),
      requires: ["client"],
      volatile: true,
    }),
    authorizationCode: fact({
      description:
        "The authorization server returned a one-time code with matching state and issuer.",
      value: of<{ readonly code: string; readonly verifier: string }>(
        z.object({ code: text, verifier: text }),
      ),
      requires: ["grant"],
      volatile: true,
      secret: true,
    }),
    // A refreshed token has at most the scope the person approved, so both
    // tokens go when the approval turns out to be too small.
    refreshToken: fact({
      description: "Ceremony holds a refresh token under the approval.",
      value: of<string>(text),
      requires: ["grant"],
      volatile: true,
      secret: true,
    }),
    accessToken: fact({
      description:
        "Ceremony holds an unexpired access token issued for this server.",
      value: of<{ readonly token: string; readonly expiresAt: string }>(
        z.object({ token: text, expiresAt: z.iso.datetime({ offset: true }) }),
      ),
      requires: ["grant"],
      volatile: true,
      secret: true,
    }),
    resourceAccess: fact({
      description: "The MCP server answers calls that carry the access token.",
      value: of<true>(z.literal(true)),
      volatile: true,
      observable: true,
    }),
  },
  operators: {
    discoverResource: operator({
      description: "Read the MCP server's protected resource metadata.",
      establishes: ["resourceMetadata"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        discovered: established("The server named its authorization server."),
        unsupported: blocked("The server publishes no resource metadata."),
        resourceMismatch: terminal(
          "resource-rejected",
          "The metadata describes a different resource from the one asked.",
        ),
        ...network,
      },
    }),
    discoverServer: operator({
      description: "Read the authorization server's metadata.",
      establishes: ["serverMetadata"],
      requires: ["resourceMetadata"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        discovered: established("The authorization server can be used."),
        unsupported: blocked(
          "The authorization server publishes neither OAuth nor OpenID metadata.",
        ),
        issuerMismatch: terminal(
          "identity-rejected",
          "The metadata names a different issuer from the one asked.",
        ),
        pkceUnsupported: terminal(
          "pkce-unsupported",
          "The metadata does not offer S256 PKCE, so going on is not safe.",
        ),
        ...network,
      },
    }),
    // Equal in cost to registering; the plan takes the one declared first.
    identifyClient: operator({
      description:
        "Use the address of the client's own metadata document as its id.",
      establishes: ["client"],
      requires: ["serverMetadata"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        identified: established(
          "The document is published and the authorization server takes one.",
        ),
        unsupported: blocked(
          "The authorization server takes no client metadata documents.",
        ),
        ...network,
      },
    }),
    registerClient: operator({
      description:
        "Register a client with the authorization server's registration endpoint.",
      establishes: ["client"],
      requires: ["serverMetadata"],
      actor: "machine",
      idempotent: false,
      outcomes: {
        registered: established("The authorization server issued a client id."),
        unsupported: blocked(
          "The authorization server has no dynamic client registration.",
        ),
        registrationRejected,
        ...network,
        ...lostReply,
      },
    }),
    authorize: operator({
      description:
        "Hand the person to the consent page, naming the MCP server as the resource.",
      establishes: ["grant", "authorizationCode"],
      requires: ["serverMetadata", "client"],
      actor: "human",
      idempotent: true,
      outcomes: {
        approved: established(
          "The person came back with a code and the expected state and issuer.",
        ),
        declined: terminal("declined", "The person refused the request."),
        stateMismatch: retry(
          "The return did not carry the state that was sent.",
        ),
        issuerMismatch: terminal(
          "identity-rejected",
          "The return names another issuer, or none where one was promised.",
        ),
        clientRejected: invalidates(
          ["client"],
          "The authorization server does not know the client.",
        ),
        resourceRejected,
        requestRejected,
        abandoned: retry("The hand-off expired before the person came back."),
        unavailable: retry(
          "The authorization server could not handle the request now.",
        ),
      },
      interface: {
        title: "Approve access",
        body: "You will sign in and approve what this connection may do on the server.",
        actions: [
          {
            id: "continue",
            label: "Continue to sign in",
            outcome: "approved",
            emphasis: "primary",
            leavesPage: true,
          },
          cancel,
        ],
      },
    }),
    exchangeCode: operator({
      description:
        "Trade the code and verifier for tokens, naming the MCP server as the resource.",
      establishes: ["accessToken", "refreshToken"],
      requires: ["authorizationCode", "client", "serverMetadata"],
      consumes: ["authorizationCode"],
      actor: "machine",
      idempotent: false,
      outcomes: {
        exchanged: established(
          "The authorization server issued the token pair.",
        ),
        codeRejected: invalidates(
          ["authorizationCode"],
          "The code had expired or was already used.",
        ),
        clientRejected: invalidates(
          ["client"],
          "The authorization server does not know the client.",
        ),
        resourceRejected,
        requestRejected,
        ...network,
        ...lostReply,
      },
    }),
    refresh: operator({
      description:
        "Use the refresh token to get a new access token for the MCP server.",
      establishes: ["accessToken", "refreshToken"],
      requires: ["refreshToken", "client", "serverMetadata"],
      actor: "machine",
      idempotent: false,
      outcomes: {
        refreshed: established(
          "The authorization server issued a new token pair.",
        ),
        refreshRejected: invalidates(
          ["refreshToken"],
          "The refresh token was revoked, expired or already rotated.",
        ),
        clientRejected: invalidates(
          ["client"],
          "The authorization server does not know the client.",
        ),
        resourceRejected,
        requestRejected,
        ...network,
        ...lostReply,
      },
    }),
    callServer: operator({
      description: "Make one harmless call to the MCP server with the token.",
      establishes: ["resourceAccess"],
      requires: ["accessToken"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        answered: established("The server answered the call."),
        tokenRejected: invalidates(
          ["accessToken"],
          "The server refused the token as expired, invalid or meant for another audience.",
        ),
        insufficientScope: invalidates(
          ["grant"],
          "The server asks for scopes the person has not approved.",
        ),
        notAllowed: terminal(
          "not-permitted",
          "The server refuses this person whatever the scope.",
        ),
        ...network,
      },
    }),
  },
  goal: ["resourceAccess"],
});

const signingKey = fact({
  description: "The host configured a key to sign requests with.",
  value: of<{ readonly keyId: string }>(z.object({ keyId: text })),
  observable: true,
  discoverable: true,
  volatile: true,
  secret: true,
  given: true,
});

const keyUnusable = invalidates(
  ["signingKey"],
  "The key is missing, expired or not fit for the algorithm.",
);

/** HTTP message signatures (RFC 9421): each request proves the key it names. */
export const requestSigning = defineCeremony({
  id: "request-signing",
  title: "Authenticate by signing requests",
  facts: {
    signingKey,
    signature: fact({
      description: "Ceremony holds an unexpired, unused signature.",
      value: of<{
        readonly signatureInput: string;
        readonly signature: string;
      }>(z.object({ signatureInput: text, signature: text })),
      requires: ["signingKey"],
      volatile: true,
      secret: true,
    }),
    signedAccess: fact({
      description: "The provider accepts requests signed with the key.",
      value: of<true>(z.literal(true)),
      requires: ["signingKey"],
      volatile: true,
      observable: true,
    }),
  },
  operators: {
    signRequest: operator({
      description:
        "Sign the parts of the request the provider asks to have covered.",
      establishes: ["signature"],
      requires: ["signingKey"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        signed: established("The signature covers what was asked."),
        componentMissing: terminal(
          "unsignable",
          "A part that has to be covered is not in the request.",
        ),
        keyUnusable,
      },
    }),
    sendSigned: operator({
      description: "Send one harmless request with its signature.",
      establishes: ["signedAccess"],
      requires: ["signature"],
      consumes: ["signature"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        accepted: established("The provider verified the signature."),
        signatureExpired: invalidates(
          ["signature"],
          "The signature is outside the time the provider accepts.",
        ),
        signatureReplayed: invalidates(
          ["signature"],
          "The provider has seen the signature's nonce before.",
        ),
        differentSignatureRequested: invalidates(
          ["signature"],
          "The provider asks for other parts or parameters to be signed.",
        ),
        keyRejected: invalidates(
          ["signingKey"],
          "The provider does not know the key or no longer trusts it.",
        ),
        signatureInvalid: terminal(
          "signature-rejected",
          "The request the provider received does not match its signature.",
        ),
        notAllowed: terminal(
          "not-permitted",
          "The provider verified the signature and refuses its holder.",
        ),
        ...network,
      },
    }),
  },
  goal: ["signedAccess"],
});

/**
 * Web Bot Auth: signed requests that name a published key directory, so a site
 * can tell which agent is calling (draft-meunier-webbotauth-httpsig-protocol-02).
 */
export const webBotAuth = defineCeremony({
  id: "web-bot-auth",
  title: "Identify the agent to websites",
  facts: {
    signingKey,
    directory: fact({
      description: "The agent's published directory lists the signing key.",
      value: of<{ readonly url: string }>(z.object({ url: z.url() })),
      requires: ["signingKey"],
      volatile: true,
      observable: true,
      discoverable: true,
    }),
    // It covers the directory's address, which the host configures, and not
    // what the directory holds, so it does not rest on `directory`.
    agentSignature: fact({
      description:
        "Ceremony holds an unexpired signature that names the agent's directory.",
      value: of<{
        readonly signatureAgent: string;
        readonly signatureInput: string;
        readonly signature: string;
      }>(
        z.object({
          signatureAgent: text,
          signatureInput: text,
          signature: text,
        }),
      ),
      requires: ["signingKey"],
      volatile: true,
      secret: true,
    }),
    recognised: fact({
      description: "The site attributes the agent's requests to its directory.",
      value: of<true>(z.literal(true)),
      requires: ["directory"],
      volatile: true,
      observable: true,
    }),
  },
  operators: {
    // Equal in cost to signing; the plan takes the one declared first.
    publishDirectory: operator({
      description: "Publish the public key in the agent's directory.",
      establishes: ["directory"],
      requires: ["signingKey"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        published: established("The directory lists the key."),
        keyUnusable,
        ...network,
      },
    }),
    signAsAgent: operator({
      description:
        "Sign the request with the web-bot-auth tag, covering the directory's address.",
      establishes: ["agentSignature"],
      requires: ["signingKey"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        signed: established("The signature is ready to send."),
        keyUnusable,
      },
    }),
    presentSignature: operator({
      description: "Send one harmless request with the signature.",
      establishes: ["recognised"],
      requires: ["agentSignature", "directory"],
      consumes: ["agentSignature"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        recognised: established("The site verified the signature."),
        signatureExpired: invalidates(
          ["agentSignature"],
          "The signature is outside the time the site accepts.",
        ),
        signatureReplayed: invalidates(
          ["agentSignature"],
          "The site has seen the signature more often than it allows.",
        ),
        differentSignatureRequested: invalidates(
          ["agentSignature"],
          "The site asks for a signature with other parts or parameters.",
        ),
        keyNotInDirectory: invalidates(
          ["directory"],
          "The site read the directory and the key is not in it.",
        ),
        directoryUnreachable: retry("The site could not read the directory."),
        malformed: terminal(
          "signature-malformed",
          "The site could not read the signature headers.",
        ),
        notAllowed: terminal(
          "not-permitted",
          "The site recognised the agent and refuses it.",
        ),
        ...network,
      },
    }),
  },
  goal: ["recognised"],
});

/** A resource that needs no authentication. No identity is claimed. */
export const publicAccess = defineCeremony({
  id: "public-access",
  title: "Use without signing in",
  facts: {
    choice: fact({
      description: "The person chose to use the resource without an account.",
      value: of<true>(z.literal(true)),
    }),
    publicAccess: fact({
      description: "The resource answers requests that carry no credential.",
      value: of<true>(z.literal(true)),
      volatile: true,
      observable: true,
    }),
  },
  operators: {
    confirmPublic: operator({
      description: "Ask whether to go on without an account.",
      establishes: ["choice"],
      actor: "human",
      idempotent: true,
      outcomes: {
        confirmed: established("The person chose public access."),
        declined: terminal(
          "declined",
          "The person chose not to go on without an account.",
        ),
      },
      interface: {
        title: "Continue without signing in",
        body: "This service is open to everyone. Nothing here will be tied to you.",
        actions: [
          {
            id: "confirm",
            label: "Continue",
            outcome: "confirmed",
            emphasis: "primary",
          },
          cancel,
        ],
      },
    }),
    readPublicly: operator({
      description: "Read the resource once with no credential.",
      establishes: ["publicAccess"],
      requires: ["choice"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        answered: established("The resource answered."),
        authorizationRequired: terminal(
          "authorization-required",
          "The resource now asks for authorization.",
        ),
        ...network,
      },
    }),
  },
  goal: ["publicAccess"],
});

export const catalog = {
  apiKey,
  httpBasic,
  oauthAuthorizationCode,
  oauthDevice,
  oauthClientCredentials,
  oauthTokenExchange,
  passwordSignIn,
  magicLink,
  passkey,
  federatedSignIn,
  mutualTls,
  openidConnect,
  authMdAnonymous,
  authMdClaim,
  accountRegistration,
  totpEnrolment,
  mcpAuthorization,
  requestSigning,
  webBotAuth,
  publicAccess,
} as const;
