/**
 * A layout as a straight-line program.
 *
 * Following Shu Ding's calculus of interfaces: the interface is one function
 * from its inputs (container width, font scale, content lengths) to the
 * position and size of every box, written as a list of operations with no
 * branches or loops. Only four operations exist: a weighted sum, a product, a
 * ReLU and a step. A breakpoint is a step that blends both outcomes; a
 * maximum is a ReLU; a line count is a sum of steps. Because the program is
 * data, the same program can be run exactly, softened, differentiated or
 * bounded over a whole range of inputs.
 */
export type Ref = number & { readonly ref: unique symbol };

export type Node =
  | { readonly op: "input"; readonly name: string }
  | {
      readonly op: "sum";
      readonly terms: readonly (readonly [number, Ref])[];
      readonly bias: number;
    }
  | { readonly op: "mul"; readonly a: Ref; readonly b: Ref }
  | { readonly op: "relu"; readonly a: Ref }
  /** 1 where the argument is zero or more, otherwise 0. */
  | { readonly op: "step"; readonly a: Ref };

/**
 * What a node was built to mean, kept beside the program. The four operations
 * compute it either way; a reading that can do better knowing the intent (a
 * bound that need not count the same term twice) may use it.
 */
export type Hint =
  | { readonly kind: "max" | "min"; readonly a: Ref; readonly b: Ref }
  | {
      readonly kind: "blend";
      readonly gate: Ref;
      readonly then: Ref;
      readonly otherwise: Ref;
    };

export class Tape {
  readonly nodes: Node[] = [];
  readonly inputs = new Map<string, Ref>();
  readonly hints = new Map<Ref, Hint>();
  private readonly products = new Map<string, Ref>();

  private push(node: Node): Ref {
    this.nodes.push(node);
    return (this.nodes.length - 1) as Ref;
  }

  input(name: string): Ref {
    const existing = this.inputs.get(name);
    if (existing !== undefined) return existing;
    const ref = this.push({ op: "input", name });
    this.inputs.set(name, ref);
    return ref;
  }

  /**
   * A weighted sum. Sums of sums are flattened and like terms merged, so a
   * quantity such as `width - (pad + (width - 2 * pad))` is stored as `pad`:
   * what cancels on paper cancels here, and bounds stay as tight as the
   * arithmetic allows.
   */
  sum(terms: readonly (readonly [number, Ref])[], bias = 0): Ref {
    const weights = new Map<Ref, number>();
    let constant = bias;
    for (const [weight, ref] of terms) {
      const node = this.nodes[ref] as Node;
      if (node.op === "sum") {
        constant += weight * node.bias;
        for (const [inner, innerRef] of node.terms) {
          weights.set(innerRef, (weights.get(innerRef) ?? 0) + weight * inner);
        }
      } else {
        weights.set(ref, (weights.get(ref) ?? 0) + weight);
      }
    }
    const merged = [...weights.entries()]
      .filter(([, weight]) => weight !== 0)
      .sort(([a], [b]) => a - b)
      .map(([ref, weight]) => [weight, ref] as const);
    return this.push({ op: "sum", terms: merged, bias: constant });
  }

  constant(value: number): Ref {
    return this.sum([], value);
  }

  add(a: Ref, b: Ref, bias = 0): Ref {
    return this.sum(
      [
        [1, a],
        [1, b],
      ],
      bias,
    );
  }

  sub(a: Ref, b: Ref, bias = 0): Ref {
    return this.sum(
      [
        [1, a],
        [-1, b],
      ],
      bias,
    );
  }

  /** `factor * a + bias`. */
  affine(a: Ref, factor: number, bias = 0): Ref {
    return this.sum([[factor, a]], bias);
  }

  /**
   * A product; by a constant it is a weighted sum, so it still cancels. The
   * same product written twice is one node, so it cancels too.
   */
  mul(a: Ref, b: Ref): Ref {
    const left = this.nodes[a] as Node;
    const right = this.nodes[b] as Node;
    if (left.op === "sum" && left.terms.length === 0) {
      return this.affine(b, left.bias);
    }
    if (right.op === "sum" && right.terms.length === 0) {
      return this.affine(a, right.bias);
    }
    const key = `${a}*${b}`;
    const product = this.products.get(key) ?? this.push({ op: "mul", a, b });
    this.products.set(key, product);
    return product;
  }

  relu(a: Ref): Ref {
    return this.push({ op: "relu", a });
  }

  step(a: Ref): Ref {
    return this.push({ op: "step", a });
  }

  max(a: Ref, b: Ref): Ref {
    const ref = this.add(b, this.relu(this.sub(a, b)));
    this.hints.set(ref, { kind: "max", a, b });
    return ref;
  }

  min(a: Ref, b: Ref): Ref {
    const ref = this.sub(a, this.relu(this.sub(a, b)));
    this.hints.set(ref, { kind: "min", a, b });
    return ref;
  }

  /** `then` where `gate` is 1 and `otherwise` where it is 0: a blend, not a branch. */
  blend(gate: Ref, then: Ref, otherwise: Ref): Ref {
    const ref = this.add(otherwise, this.mul(gate, this.sub(then, otherwise)));
    this.hints.set(ref, { kind: "blend", gate, then, otherwise });
    return ref;
  }

  /**
   * `a - b`, worked out for each side of the maximum, minimum or blend that
   * `b` was built as. A plain sum flattens `b` and what is subtracted from one
   * side no longer cancels with it: `c - min(a, c)` is bounded only by a range
   * of `a`, where the two sides show it is never negative.
   */
  less(a: Ref, b: Ref): Ref {
    const hint = this.hints.get(b);
    switch (hint?.kind) {
      case "blend":
        return this.blend(
          hint.gate,
          this.less(a, hint.then),
          this.less(a, hint.otherwise),
        );
      case "max":
        return this.min(this.less(a, hint.a), this.less(a, hint.b));
      case "min":
        return this.max(this.less(a, hint.a), this.less(a, hint.b));
      default:
        return this.sub(a, b);
    }
  }

  /** `a + by`, still a maximum, a minimum or a blend where `a` was built as one. */
  shift(a: Ref, by: number): Ref {
    const hint = this.hints.get(a);
    switch (hint?.kind) {
      case "blend":
        return this.blend(
          hint.gate,
          this.shift(hint.then, by),
          this.shift(hint.otherwise, by),
        );
      case "max":
        return this.max(this.shift(hint.a, by), this.shift(hint.b, by));
      case "min":
        return this.min(this.shift(hint.a, by), this.shift(hint.b, by));
      default:
        return this.affine(a, 1, by);
    }
  }

  /** `then` where `condition` is zero or more, `otherwise` elsewhere. */
  when(condition: Ref, then: Ref, otherwise: Ref): Ref {
    return this.blend(this.step(condition), then, otherwise);
  }

  /**
   * How many whole `unit`s fit under `amount`, plus one: the number of lines a
   * run of text needs. One step per possible count, up to `most`.
   */
  countUp(amount: Ref, unit: Ref, most: number): Ref {
    const steps: (readonly [number, Ref])[] = [];
    for (let k = 1; k < most; k += 1) {
      steps.push([
        1,
        this.step(
          this.sum([
            [1, amount],
            [-k, unit],
          ]),
        ),
      ]);
    }
    return this.sum(steps, 1);
  }
}

/**
 * The part of a program its `wanted` nodes are computed from, and where they
 * are in it. A node they do not rest on cannot change their value, so what is
 * shown of the part holds for the whole.
 */
export function slice(
  tape: Tape,
  wanted: readonly Ref[],
): { readonly tape: Tape; readonly wanted: readonly Ref[] } {
  const operands = (ref: Ref): readonly Ref[] => {
    const node = tape.nodes[ref] as Node;
    const hint = tape.hints.get(ref);
    return [
      ...(node.op === "sum"
        ? node.terms.map(([, term]) => term)
        : node.op === "mul"
          ? [node.a, node.b]
          : node.op === "input"
            ? []
            : [node.a]),
      ...(hint === undefined
        ? []
        : hint.kind === "blend"
          ? [hint.gate, hint.then, hint.otherwise]
          : [hint.a, hint.b]),
    ];
  };
  const kept = new Set<Ref>();
  const rest = [...wanted];
  for (let ref = rest.pop(); ref !== undefined; ref = rest.pop()) {
    if (kept.has(ref)) continue;
    kept.add(ref);
    rest.push(...operands(ref));
  }
  const part = new Tape();
  const moved = new Map<Ref, Ref>();
  const to = (ref: Ref): Ref => moved.get(ref) as Ref;
  // Operands come before the nodes that use them, and stay in that order.
  tape.nodes.forEach((node, index) => {
    const from = index as Ref;
    if (!kept.has(from)) return;
    const ref = part.nodes.length as Ref;
    moved.set(from, ref);
    switch (node.op) {
      case "input":
        part.nodes.push(node);
        part.inputs.set(node.name, ref);
        break;
      case "sum":
        part.nodes.push({
          ...node,
          terms: node.terms.map(([weight, term]) => [weight, to(term)]),
        });
        break;
      case "mul":
        part.nodes.push({ ...node, a: to(node.a), b: to(node.b) });
        break;
      default:
        part.nodes.push({ ...node, a: to(node.a) });
    }
    const hint = tape.hints.get(from);
    if (hint === undefined) return;
    part.hints.set(
      ref,
      hint.kind === "blend"
        ? {
            ...hint,
            gate: to(hint.gate),
            then: to(hint.then),
            otherwise: to(hint.otherwise),
          }
        : { ...hint, a: to(hint.a), b: to(hint.b) },
    );
  });
  return { tape: part, wanted: wanted.map(to) };
}

/** What it takes to run a tape: a meaning for each of the four operations. */
export interface Algebra<T> {
  constant(value: number): T;
  sum(terms: readonly (readonly [number, T])[], bias: number): T;
  mul(a: T, b: T): T;
  relu(a: T): T;
  step(a: T): T;
  /** Tighten a computed value using what the node was built to mean. */
  refine?(value: T, hint: Hint, at: (ref: Ref) => T): T;
}

/** `assumed` fixes the value of chosen step nodes, for reasoning by cases. */
export function run<T>(
  tape: Tape,
  algebra: Algebra<T>,
  inputs: Readonly<Record<string, T>>,
  assumed?: ReadonlyMap<Ref, T>,
): T[] {
  const values: T[] = [];
  const at = (ref: Ref): T => values[ref] as T;
  for (let index = 0; index < tape.nodes.length; index += 1) {
    const node = tape.nodes[index] as Node;
    const fixed = assumed?.get(index as Ref);
    if (fixed !== undefined) {
      values.push(fixed);
      continue;
    }
    switch (node.op) {
      case "input": {
        const value = inputs[node.name];
        if (value === undefined) throw new Error(`no input "${node.name}"`);
        values.push(value);
        break;
      }
      case "sum":
        values.push(
          algebra.sum(
            node.terms.map(([weight, ref]) => [weight, values[ref] as T]),
            node.bias,
          ),
        );
        break;
      case "mul":
        values.push(algebra.mul(values[node.a] as T, values[node.b] as T));
        break;
      case "relu":
        values.push(algebra.relu(values[node.a] as T));
        break;
      case "step":
        values.push(algebra.step(values[node.a] as T));
        break;
    }
    const hint = tape.hints.get(index as Ref);
    if (hint !== undefined && algebra.refine !== undefined) {
      values[index] = algebra.refine(values[index] as T, hint, at);
    }
  }
  return values;
}
