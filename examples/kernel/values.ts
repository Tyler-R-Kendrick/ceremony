/**
 * A value for every fact of every flow, in the words of a provider that lives
 * in the harness, and what the page draws of the ones it shows. Nothing here is
 * anybody's: each value is made up from a number.
 */

/** Markers a secret carries, so that one that ever reached the page is found. */
const KEY = "PRIVATE-KEY-";
const SECRET = "ghs_SECRET_";
const CODE = "manifest-code-";

/** What a value is made from. */
export interface Making {
  /** No other value of the flow has it. */
  readonly serial: number;
  /** Which run of the flow this is, from 1. */
  readonly run: number;
  /** What the person typed for this fact, or "". */
  readonly typed: string;
  /** The most characters the page shows of the fact, where it shows it. */
  readonly longest: number;
}

/**
 * Text between `start` and `end` that takes the page's room: its length changes
 * from run to run and is at times the longest there is, in the widest letters
 * there are, so whoever explores the page sees every size without typing one.
 */
function sized(
  { run, longest }: Making,
  start: string,
  end: string = "",
): string {
  const room = Math.max(0, longest - start.length - end.length);
  const fillings = [
    "",
    "W".repeat(room),
    "-cat".repeat(5).slice(0, room),
    "-cat".repeat(longest).slice(0, Math.max(0, room - 1)),
  ];
  return `${start}${fillings[(run - 1) % fillings.length]}${end}`;
}

const secret = ({ serial }: Making): string => `${SECRET}${serial}`;
const token = (making: Making) => ({
  token: secret(making),
  expiresAt: "2099-01-01T00:00:00Z",
});
const endpoints = {
  issuer: "https://id.example",
  authorizationEndpoint: "https://id.example/authorize",
  tokenEndpoint: "https://id.example/token",
};
const held = (): true => true;

/** An address to open and the code to enter there, which is always last. */
const userCode = (making: Making) => {
  const code = `CODE-${making.serial}`;
  const address = sized(
    // The page puts one space between the two.
    { ...making, longest: making.longest - code.length - 1 },
    "https://id.example/device?at=",
  );
  return { userCode: code, verificationUri: address };
};

/** By the name of the fact. Flows that share a name share its meaning. */
const values: Readonly<Record<string, (making: Making) => unknown>> = {
  // GitHub
  target: (making) => ({
    login: making.typed || sized(making, "octo"),
    kind: "User",
  }),
  manifestCode: ({ serial }) => `${CODE}${serial}`,
  app: ({ serial }) => ({
    appId: serial,
    slug: `ceremony-${serial}`,
    privateKey: `${KEY}${serial}`,
    clientId: `client-${serial}`,
    clientSecret: `${SECRET}${serial}`,
  }),
  installation: ({ serial }) => ({ installationId: serial }),
  token,
  userGrant: secret,
  userRefresh: secret,
  userToken: token,

  // API keys and passwords. What a person types as one is not kept.
  entered: (making) => ({ key: secret(making) }),
  credential: (making) => ({ key: secret(making) }),
  password: (making) => ({ identifier: "octo", password: secret(making) }),
  primary: (making) => ({ attempt: secret(making) }),
  oneTimeCode: secret,

  // OAuth
  client: ({ serial }) => ({ clientId: `client-${serial}` }),
  clientSecret: (making) => ({
    clientId: `client-${making.serial}`,
    clientSecret: secret(making),
  }),
  authorizationCode: (making) => ({
    code: secret(making),
    verifier: secret(making),
  }),
  accessToken: token,
  refreshToken: secret,
  subjectToken: secret,
  deviceGrant: userCode,
  signingKey: (making) => ({ keyId: secret(making) }),
  assertion: secret,

  // Signing in
  address: (making) => making.typed || sized(making, "octo", "@mail.example"),
  linkToken: secret,
  challenge: ({ serial }) => `challenge-${serial}`,
  trust: () => ({ issuer: endpoints.issuer }),
  session: (making) => ({ sessionId: secret(making) }),
  issuerMetadata: () => ({ ...endpoints, jwksUri: "https://id.example/jwks" }),
  idToken: (making) => ({
    token: secret(making),
    nonce: `nonce-${making.serial}`,
    clientId: "client",
  }),
  certificate: (making) => ({ fingerprint: secret(making) }),
  channel: held,
  signIn: token,
  targetChoice: ({ typed }) => typed || "octo",
  boundAccess: () => ({ target: "octo" }),

  // auth.md
  claimToken: secret,
  identityAssertion: secret,
  anonymousAccess: token,
  email: ({ typed }) => typed || "octo@mail.example",
  claimAttempt: userCode,
  accessAttempt: userCode,
  linkAttempt: userCode,
  claimedAssertion: secret,
  claimedAccess: token,
  identityConsent: held,
  agentAssertion: secret,

  // Registering
  details: (making) => ({
    address: "octo@mail.example",
    password: secret(making),
  }),
  pendingAccount: ({ serial }) => ({ registrationId: `pending-${serial}` }),
  confirmationCode: secret,
  linkFollowed: held,
  account: ({ serial }) => ({ accountId: `account-${serial}` }),
  sharedSecret: (making) => ({
    enrolmentId: `enrolment-${making.serial}`,
    key: secret(making),
  }),
  enrolmentCode: secret,
  secondFactor: ({ serial }) => ({ factorId: `factor-${serial}` }),

  // MCP
  resourceMetadata: () => ({
    resource: "https://mcp.example/",
    authorizationServer: endpoints.issuer,
  }),
  serverMetadata: () => ({
    ...endpoints,
    clientIdMetadataDocumentSupported: true,
    issuerInResponse: true,
  }),
  grant: () => ({ resource: "https://mcp.example/" }),
  resourceAccess: held,

  // Signed requests, and none at all
  signature: (making) => ({
    signatureInput: "sig1=()",
    signature: secret(making),
  }),
  signedAccess: held,
  directory: () => ({ url: "https://agent.example/keys" }),
  agentSignature: (making) => ({
    signatureAgent: "https://agent.example",
    signatureInput: "sig1=()",
    signature: secret(making),
  }),
  recognised: held,
  choice: held,
  publicAccess: held,
};

const basic = (making: Making) => ({
  username: "octo",
  password: secret(making),
});

/** What a flow has in a fact where another flow has something else. */
const own: typeof values = {
  "openid-connect/authorizationCode": (making) => ({
    code: secret(making),
    verifier: secret(making),
    nonce: `nonce-${making.serial}`,
  }),
  "http-basic/entered": basic,
  "http-basic/credential": basic,
};

export function valueOf(
  ceremony: string,
  fact: string,
  making: Making,
): unknown {
  const make = own[`${ceremony}/${fact}`] ?? values[fact];
  if (make === undefined) throw new Error(`no value for "${fact}"`);
  return make(making);
}

interface UserCode {
  readonly userCode: string;
  readonly verificationUri: string;
}
const wordsOfCode = (value: unknown): string => {
  const { userCode: code, verificationUri } = value as UserCode;
  return `${verificationUri} ${code}`;
};

/** The words an interface shows for each fact one may show. */
export const words: Readonly<Record<string, (value: unknown) => string>> = {
  target: (value) => (value as { readonly login: string }).login,
  address: (value) => value as string,
  deviceGrant: wordsOfCode,
  claimAttempt: wordsOfCode,
  accessAttempt: wordsOfCode,
  linkAttempt: wordsOfCode,
};
