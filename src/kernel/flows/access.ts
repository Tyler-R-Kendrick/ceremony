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
 *
 * A token found to have lost some of its access is not the fact either, but it
 * stays for runs that need no more than it has left. What it lost is only ever
 * taken from its record: of two findings about one token, what both saw is left.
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
  sameKept,
  type Adapters,
  type HumanAnswer,
  type ProbeContext,
  type ProbeResult,
  type Reduced,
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

/**
 * What the vault has under a name of `placeOf`. `from` is there when the value
 * is also kept without a record, under the fact's own name: the version it had
 * there. The record is about that value and is worth nothing once it is changed
 * or gone, so one change under one name ends both.
 *
 * `instead` is there when the value replaces one without a record: the version
 * that one had. From this record on it counts as gone, though deleting it is a
 * change of its own that comes later, so it is never found where the newer value
 * is dropped in between. A record that takes this one's place says the same.
 */
interface Kept extends Held {
  readonly from?: string;
  readonly instead?: string;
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
  return sameKept(token(a), token(b));
}

/** `value` with these scopes, if it is one that states its scopes. */
const stating = (value: unknown, scopes: readonly string[]): unknown =>
  stated(value) === undefined
    ? value
    : { ...(value as object), scope: scopes.join(" ") };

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

  /** The scopes that everything in `held` has, or undefined for nothing. */
  const common = (held: readonly Held[]): readonly string[] | undefined =>
    held.length === 0
      ? undefined
      : held
          .map((each) => each.access.scopes)
          .reduce((a, b) => a.filter((scope) => b.includes(scope)));

  // A value stored by the flow when it was run without `asking` has no record.
  // Whose it is, is not known, so it is nobody's but the default's.
  const unrecorded = asked.audience === undefined && asked.tenant === undefined;
  // What such a value does not state about itself is not known.
  const guessed = (value: unknown): Held => ({
    value,
    access: withScopes(stated(value) ?? []),
  });

  /**
   * The vault with facts that have a role as `Held`. The version of such a fact
   * is that of both names it may be kept under.
   */
  const heldIn = (vault: Vault) => {
    /** What is there, whether this run has a use for it or not, by its names. */
    const everything = async (fact: string) => {
      const out: {
        readonly names: readonly string[];
        readonly held: Held;
        readonly instead?: string | undefined;
      }[] = [];
      const name = placeOf(fact, asked);
      const kept = (await vault.get(name)) as Kept | undefined;
      const bare = unrecorded ? await vault.get(fact) : undefined;
      const now = await vault.version(fact);
      const recorded = kept?.from !== undefined && kept.from === now;
      if (kept !== undefined && (kept.from === undefined || recorded)) {
        const { value, access } = kept;
        out.push({
          // The value without the record goes first: the record goes with it.
          names: recorded ? [fact, name] : [name],
          held: { value, access },
          instead: kept.instead,
        });
      }
      if (bare !== undefined && !recorded && kept?.instead !== now) {
        out.push({ names: [fact], held: guessed(bare) });
      }
      return out;
    };
    /** What is there for this run. */
    const found = async (fact: string) =>
      (await everything(fact)).filter(({ held }) => fits(fact, held.access));
    /** What is known of the token in `value`, if the vault has it. */
    const known = async (
      fact: string,
      value: unknown,
    ): Promise<Held | undefined> =>
      (await everything(fact)).find(({ held }) => sameToken(held.value, value))
        ?.held;
    /**
     * Take from the token in `value` what `access` lacks, whatever else has been
     * found out about it, and nothing from any other token. False when there is
     * nothing to take. A change is refused only when another run has made one,
     * and then all is read again.
     */
    const narrow = async (
      fact: string,
      { value, access }: Held,
    ): Promise<boolean> => {
      const name = placeOf(fact, asked);
      for (;;) {
        // The versions first: a change over them is one of what is read next.
        const recorded = await vault.version(name);
        const before = await vault.version(fact);
        const places = await everything(fact);
        const place = places.find(({ held }) => sameToken(held.value, value));
        if (place === undefined) return false;
        const { held, names, instead } = place;
        const scopes = held.access.scopes.filter((scope) =>
          access.scopes.includes(scope),
        );
        if (scopes.length === held.access.scopes.length) return false;
        const left = {
          value: stating(held.value, scopes),
          access: withScopes(scopes),
        };
        const bare = names.includes(fact);
        // Where another token has the record, the value itself says what is left:
        // one without a record has no scopes but those it states.
        const made =
          bare && places.length > 1
            ? await vault.put(fact, left.value, before)
            : await vault.put(
                name,
                bare ? { ...left, from: before } : { ...left, instead },
                recorded,
              );
        if (made) return true;
      }
    };
    /**
     * The version of what is there for this run. A value without a record counts
     * unless one with a record of its own is used in its place.
     */
    const version = async (fact: string): Promise<string> => {
      if (roleOf(fact) === undefined) return vault.version(fact);
      const name = placeOf(fact, asked);
      const recorded = await vault.version(name);
      const kept = (await vault.get(name)) as Kept | undefined;
      const alone =
        kept !== undefined &&
        kept.from === undefined &&
        fits(fact, kept.access);
      return JSON.stringify([
        recorded,
        alone || !unrecorded ? null : await vault.version(fact),
      ]);
    };
    /** The version under each name in what `version` gave. */
    const split = (over: string) =>
      JSON.parse(over) as readonly [recorded: string, bare: string | null];

    return {
      // No fact is staged under its own name, so none has a role here.
      ...(vault.stage && { stage: vault.stage.bind(vault) }),
      get: async (fact: string): Promise<unknown> =>
        roleOf(fact) === undefined
          ? vault.get(fact)
          : (await found(fact))[0]?.held,
      version,
      put: async (
        fact: string,
        value: unknown,
        over?: string,
      ): Promise<boolean> => {
        if (roleOf(fact) === undefined) return vault.put(fact, value, over);
        const name = placeOf(fact, asked);
        const held = value as Held;
        const [recorded, before] =
          over === undefined ? [undefined, null] : split(over);
        const kept = (await vault.get(name)) as Kept | undefined;
        const bare = await vault.get(fact);
        const now = await vault.version(fact);
        if (before !== null && now !== before) return false;
        // What the record there now replaces, this one replaces too.
        let instead = kept?.instead === now ? now : undefined;
        if (before !== null && bare !== undefined && instead === undefined) {
          if (sameToken(bare, held.value)) {
            return vault.put(name, { ...held, from: before }, recorded);
          }
          if (fits(fact, guessed(bare).access) && fits(fact, held.access)) {
            instead = before;
          }
        }
        if (instead === undefined) return vault.put(name, held, recorded);
        const done = await vault.put(name, { ...held, instead }, recorded);
        // Done last, and also when the first change was refused: a caller before
        // this one may have got no further.
        await vault.delete(fact, instead);
        return done;
      },
      // A value with less access than this run asks for is not the fact that
      // went. It stays for a run that asks for no more than it has.
      delete: async (fact: string, over?: string): Promise<boolean> => {
        if (roleOf(fact) === undefined) return vault.delete(fact, over);
        const places = await found(fact);
        // What the value replaced goes first, or it would be found again.
        for (const { instead } of places) {
          if (instead !== undefined) await vault.delete(fact, instead);
        }
        const names = places.flatMap((place) => place.names);
        if (names.length === 0) {
          return over === undefined || over === (await version(fact));
        }
        const [recorded, bare] = over === undefined ? [] : split(over);
        let done = true;
        for (const name of names) {
          if (name === fact && bare === null) continue;
          const made = await vault.delete(
            name,
            name === fact ? (bare ?? undefined) : recorded,
          );
          done &&= made;
        }
        return done;
      },
      known,
      narrow,
    } satisfies Vault & Record<string, unknown>;
  };

  /**
   * The same vault for a run. What a run finds a token to have lost is taken from
   * what the vault says of it, also when the token is of no more use to this run.
   * A run that comes late with what it found out about a token does not undo what
   * another has found, but adds to it.
   */
  const heldForRun = (vault: Vault) => {
    const held = heldIn(vault);
    return {
      ...held,
      put: async (fact, value, over) => {
        if (roleOf(fact) === undefined) return held.put(fact, value, over);
        const mine = value as Held;
        if (!fits(fact, mine.access)) return held.narrow(fact, mine);
        if (await held.put(fact, mine, over)) return true;
        // An approval is only ever added to: one refused here has found nothing
        // lost, and another run may have had more approved meanwhile.
        return roleOf(fact) === "token" && held.narrow(fact, mine);
      },
    } satisfies Vault & Record<string, unknown>;
  };

  const plain = (fact: string, value: unknown): unknown =>
    roleOf(fact) === undefined ? value : (value as Held | undefined)?.value;

  const plainValues = (values: Values): Values =>
    Object.fromEntries(
      Object.entries(values).map(([fact, value]) => [fact, plain(fact, value)]),
    );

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
    known: ReturnType<typeof heldForRun>["known"],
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
          async ({
            read,
          }: ProbeContext): Promise<ProbeResult<unknown> | Reduced> => {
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
            const mine =
              role === "proof" ? undefined : await known(fact, result.value);
            const scopes =
              role === "proof" ? common(seen) : mine?.access.scopes;
            const found = withScopes(stated(result.value) ?? scopes ?? []);
            const value = { value: result.value, access: found };
            if (covers(found, asked)) return { held: true, value };
            // Another token than the one held is not written anywhere.
            return mine === undefined
              ? { held: false }
              : { held: false, left: value };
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
        version: held.version,
        put: async (fact, value, over) =>
          held.put(
            fact,
            roleOf(fact) === undefined
              ? value
              : { value, access: withScopes(stated(value) ?? asked.scopes) },
            over,
          ),
        delete: held.delete,
      };
    },
    advance: async (deps, answer) => {
      const vault = heldForRun(deps.vault);
      const status = await advance(
        wrapped,
        {
          ...deps,
          // The run's requests are named after what it asks for, so an
          // approval of one access is never taken for an approval of another.
          runId: `${deps.runId}:${await digest(asked)}`,
          vault,
          adapters: {
            probes: probesFor(vault.known, deps.adapters.probes as never),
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
