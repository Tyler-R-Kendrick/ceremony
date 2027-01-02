/**
 * What a flow is asked for: which scopes, at which audience, in which tenant.
 *
 * A declaration says what kind of token a flow ends with. Whether a token that
 * is already held is the one wanted depends on the request, so the request is
 * a parameter of the flow.
 *
 * Every value whose fact declares `access` is kept together with the access it
 * is good for. A run sees such a value only when it covers what the run asks
 * for: every scope, at the same audience, in the same tenant. Any other value
 * is not the fact, so the controller plans as if nothing were there. A request
 * that is still to be approved has to match exactly, or a person would be asked
 * for more than the run needs. What a flow learns about the server itself has no
 * scopes, so only the audience and tenant have to be the same. Values for
 * another audience or tenant have a place of their own in the vault.
 */
import {
  checked,
  checkValue,
  type Ceremony,
  type FactDecl,
  type Facts,
  type OperatorDecl,
  type Operators,
} from "../ceremony.js";
import {
  advance,
  type Adapters,
  type HumanAnswer,
  type ProbeContext,
  type ProbeResult,
  type RunDeps,
  type RunStatus,
  type Vault,
} from "../run.js";

export interface Access {
  /** A set: order and repetition mean nothing. */
  readonly scopes: readonly string[];
  /** The API or resource the token is for. Left out, it is the provider's own default. */
  readonly audience?: string | undefined;
  /** The tenant or organization the token acts in. */
  readonly tenant?: string | undefined;
}

/** A flow together with the access it is asked for. */
export interface Asked<F extends Facts, O extends Operators> {
  readonly ceremony: Ceremony<F, O>;
  /**
   * `advance` for this flow and this access. A run is asked for one access: an
   * answer to a request it opened for another is ignored.
   */
  advance(deps: RunDeps<F, O>, answer?: HumanAnswer): Promise<RunStatus>;
  /** The values in `vault` as this flow and this access see them. */
  view(vault: Vault): Vault;
}

/** A value and what it is good for, as the vault keeps it. */
interface Held {
  readonly value: unknown;
  readonly access: Access;
}

type Values = Readonly<Record<string, unknown>>;

const scopesIn = (list: string): string[] =>
  [...new Set(list.split(/\s+/).filter((scope) => scope !== ""))].sort();

const covers = (held: Access, asked: Access): boolean =>
  held.audience === asked.audience &&
  held.tenant === asked.tenant &&
  asked.scopes.every((scope) => held.scopes.includes(scope));

/** The scopes a value states itself, in OAuth's `scope` field. */
function stated(value: unknown): string[] | undefined {
  const scope = (value as { readonly scope?: unknown } | null | undefined)
    ?.scope;
  return typeof scope === "string" ? scopesIn(scope) : undefined;
}

/** Two readings of one token may differ in everything but the token. */
function sameToken(a: unknown, b: unknown): boolean {
  const token = (value: unknown): unknown =>
    (value as { readonly token?: unknown } | null | undefined)?.token ?? value;
  return token(a) === token(b);
}

/** Where values for one audience and tenant are kept. */
const placeOf = (fact: string, { audience, tenant }: Access): string =>
  `${fact}@${JSON.stringify([audience ?? null, tenant ?? null])}`;

/**
 * How a step ends that was answered with less than the run asks for. A refresh
 * leads back to the person; anything else was the provider's answer to the
 * request, and asking again would only get the same one.
 */
const LESSER = ["refreshRejected", "requestRejected"] as const;

const lesserOutcome = (op: OperatorDecl): string =>
  LESSER.find((tag) => tag in op.outcomes) ?? "#lesser";

export function asking<F extends Facts, O extends Operators>(
  flow: Ceremony<F, O>,
  access: Access,
): Asked<F, O> {
  const facts: Facts = flow.facts;
  const operators: Operators = flow.operators;
  const roleOf = (fact: string) => facts[fact]?.access;
  const hasScopes = (fact: string): boolean =>
    roleOf(fact) !== undefined && roleOf(fact) !== "place";
  if (!Object.keys(facts).some((fact) => roleOf(fact) === "token")) {
    throw new TypeError(
      `"${flow.id}" ends with no token that has scopes, an audience or a tenant`,
    );
  }
  const asked: Access = {
    scopes: scopesIn(access.scopes.join(" ")),
    audience: access.audience,
    tenant: access.tenant,
  };
  const withScopes = (scopes: readonly string[]): Access => ({
    ...asked,
    scopes,
  });

  const fits = (fact: string, held: Access): boolean =>
    covers(hasScopes(fact) ? held : { ...held, scopes: asked.scopes }, asked) &&
    (roleOf(fact) !== "request" || covers(asked, held));

  /** The vault as the interpreter uses it: facts with a role are `Held`. */
  const heldIn = (vault: Vault) => {
    /** Every place the fact may be, with what is there for this run. */
    const found = async (fact: string) => {
      const out: { readonly key: string; readonly held: Held }[] = [];
      const key = placeOf(fact, asked);
      const held = (await vault.get(key)) as Held | undefined;
      if (held !== undefined) out.push({ key, held });
      // A value stored by the flow when it was run without `asking`. What it
      // does not state about itself is not known.
      if (asked.audience === undefined && asked.tenant === undefined) {
        const value = await vault.get(fact);
        if (value !== undefined) {
          const held = { value, access: withScopes(stated(value) ?? []) };
          out.push({ key: fact, held });
        }
      }
      return out.filter((place) => fits(fact, place.held.access));
    };
    return {
      get: async (fact: string): Promise<unknown> =>
        roleOf(fact) === undefined
          ? vault.get(fact)
          : (await found(fact))[0]?.held,
      put: async (fact: string, value: unknown): Promise<void> =>
        vault.put(
          roleOf(fact) === undefined
            ? fact
            : placeOf(fact, (value as Held).access),
          value,
        ),
      // A value with less access than this run asks for is not the fact that
      // went. It stays for a run that asks for no more than it has.
      delete: async (fact: string): Promise<void> => {
        if (roleOf(fact) === undefined) return vault.delete(fact);
        for (const { key } of await found(fact)) await vault.delete(key);
      },
    } satisfies Vault;
  };

  const plain = (fact: string, value: unknown): unknown =>
    roleOf(fact) === undefined ? value : (value as Held | undefined)?.value;

  const plainValues = (values: Values): Values =>
    Object.fromEntries(
      Object.entries(values).map(([fact, value]) => [fact, plain(fact, value)]),
    );

  /** The scopes that everything in `held` has, or undefined for nothing. */
  const common = (held: readonly Held[]): readonly string[] | undefined =>
    held.length === 0
      ? undefined
      : held
          .map((each) => each.access.scopes)
          .reduce((a, b) => a.filter((scope) => b.includes(scope)));

  /**
   * What `op` established, each value with its access. `inputs` are the held
   * values it used. Undefined when a value has less than the run asks for.
   */
  const issued = (
    op: OperatorDecl,
    inputs: Values,
    values: Values,
  ): Values | undefined => {
    const used = op.requires.filter(hasScopes);
    const before = common(
      used
        .map((fact) => inputs[fact] as Held | undefined)
        .filter((held) => held !== undefined),
    );
    // A step that replaces the approval it uses is a refresh: it asks for the
    // scopes of this run, and what was approved stays approved (RFC 6749,
    // section 6). Any other step passes on all of what it was given.
    const renews = used.some((fact) => op.establishes.includes(fact));
    const said = op.establishes
      .map((fact) => (hasScopes(fact) ? stated(values[fact]) : undefined))
      .find((scopes) => scopes !== undefined);
    const got = said ?? (renews ? undefined : before) ?? asked.scopes;
    if (!covers(withScopes(got), asked)) return undefined;
    const approved = renews
      ? scopesIn([...(before ?? []), ...got].join(" "))
      : got;
    return Object.fromEntries(
      Object.entries(values).map(([fact, value]) => {
        const role = roleOf(fact);
        if (role === undefined || value === undefined) return [fact, value];
        const scopes = {
          token: got,
          proof: got,
          approval: approved,
          request: asked.scopes,
          place: asked.scopes,
        };
        return [
          fact,
          {
            value,
            access: withScopes(scopes[role]),
          } satisfies Held,
        ];
      }),
    );
  };

  const probesFor = (
    probes: Record<
      string,
      (context: ProbeContext) => Promise<ProbeResult<unknown>>
    >,
  ) =>
    Object.fromEntries(
      Object.entries(probes).map(([fact, probe]) => {
        const role = roleOf(fact);
        return [
          fact,
          async ({ read }: ProbeContext): Promise<ProbeResult<unknown>> => {
            const seen: Held[] = [];
            const result = await probe({
              read: async (other) => {
                const value = await read(other);
                if (roleOf(other) === undefined) return value;
                if (value !== undefined && hasScopes(other))
                  seen.push(value as Held);
                return plain(other, value);
              },
            });
            if (!result.held || result.value === undefined) return result;
            if (role === undefined) return result;
            if (role === "place")
              return {
                held: true,
                value: { value: result.value, access: asked },
              };
            // A probe that states no scopes says nothing new about a token the
            // vault has, and nothing at all about one it does not have. A
            // proof is worth what the values it was made with are worth.
            const mine = (await read(fact)) as Held | undefined;
            const known =
              role === "proof"
                ? common(seen)
                : mine !== undefined && sameToken(mine.value, result.value)
                  ? mine.access.scopes
                  : undefined;
            const found = withScopes(stated(result.value) ?? known ?? []);
            return covers(found, asked)
              ? { held: true, value: { value: result.value, access: found } }
              : { held: false };
          },
        ];
      }),
    );

  type Act = (context: { readonly values: Values }) => Promise<{
    readonly outcome: string;
    readonly values?: Values;
  }>;
  const operatorsFor = (acts: Record<string, Act>) =>
    Object.fromEntries(
      Object.entries(acts).map(([id, act]) => [
        id,
        (async (context) => {
          const result = await act({
            ...context,
            values: plainValues(context.values),
          });
          const op = operators[id];
          if (op === undefined || result.values === undefined) return result;
          const values = issued(op, context.values, result.values);
          return values === undefined
            ? { outcome: lesserOutcome(op) }
            : { ...result, values };
        }) satisfies Act,
      ]),
    );

  /** The person's answer, with the access each of its values has. */
  const answered = async (
    deps: RunDeps<F, O>,
    held: Vault,
    answer: HumanAnswer,
  ): Promise<HumanAnswer> => {
    const open = (await deps.journal.read()).findLast(
      (entry) => entry.kind === "begin",
    );
    const op =
      open?.kind === "begin" && open.work.kind === "act"
        ? operators[open.work.operator]
        : undefined;
    const outcome =
      answer.outcome ??
      op?.interface?.actions.find((action) => action.id === answer.action)
        ?.outcome;
    if (
      op === undefined ||
      answer.values === undefined ||
      outcome === undefined ||
      op.outcomes[outcome]?.effect.kind !== "established"
    )
      return answer;
    const inputs: Record<string, unknown> = {};
    for (const fact of op.requires) inputs[fact] = await held.get(fact);
    const values = issued(op, inputs, answer.values);
    return values === undefined
      ? { requestId: answer.requestId, outcome: lesserOutcome(op) }
      : { ...answer, values };
  };

  /** The flow with validators that look inside `Held`. */
  const wrapped = {
    ...flow,
    facts: Object.fromEntries(
      Object.entries(facts).map(([name, fact]) => [name, inside(fact)]),
    ),
  } as unknown as Ceremony<F, O>;

  return {
    ceremony: flow,
    view: (vault) => {
      const held = heldIn(vault);
      return {
        get: async (fact) => plain(fact, await held.get(fact)),
        put: async (fact, value) =>
          held.put(
            fact,
            roleOf(fact) === undefined
              ? value
              : { value, access: withScopes(stated(value) ?? asked.scopes) },
          ),
        delete: (fact) => held.delete(fact),
      };
    },
    advance: async (deps, answer) => {
      const vault = heldIn(deps.vault);
      const status = await advance(
        wrapped,
        {
          ...deps,
          // The run's requests are named after what it asks for, so an
          // approval of one access is never taken for an approval of another.
          runId: `${deps.runId}:${await digest(asked)}`,
          vault,
          adapters: {
            probes: probesFor(deps.adapters.probes as never),
            operators: operatorsFor(deps.adapters.operators as never),
          } as unknown as Adapters<F, O>,
        },
        answer && (await answered(deps, vault, answer)),
      );
      if (status.status !== "awaiting") return status;
      const { request } = status;
      return {
        ...status,
        request: { ...request, shows: plainValues(request.shows) },
      };
    },
  };
}

/** The same fact, for values kept as `Held` when it has a role. */
function inside(fact: FactDecl): FactDecl {
  if (fact.access === undefined || !checked(fact.value)) return fact;
  return {
    ...fact,
    value: {
      schema: {
        "~standard": {
          version: 1,
          vendor: "ceremony",
          validate: async (candidate) => {
            const held = candidate as Held;
            const seen = await checkValue(fact.value, held.value);
            if (!seen.ok) return { issues: [{ message: "not a value" }] };
            return {
              value:
                seen.value === undefined
                  ? undefined
                  : { value: seen.value, access: held.access },
            };
          },
        },
      },
    },
  };
}

/** A short name for an access: equal for equal ones, and safe in an id. */
async function digest({ scopes, audience, tenant }: Access): Promise<string> {
  const bytes = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify([scopes, audience ?? null, tenant ?? null]),
    ),
  );
  return [...new Uint8Array(bytes, 0, 8)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
