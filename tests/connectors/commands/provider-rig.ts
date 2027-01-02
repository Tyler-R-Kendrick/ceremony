import type { TestContext } from "node:test";
import type { ActorContext } from "../../../src/core/operation-contracts.js";
import type { ConnectorAdapter } from "../../../src/server/connectors/adapter.js";
import type { RuntimeBinding } from "../../../src/server/connectors/binding.js";
import { ConnectorAdapterRegistry } from "../../../src/server/connectors/index.js";
import {
  ConnectorCommandService,
  defaultConnectorPolicy,
} from "../../../src/server/connectors/commands/index.js";
import type {
  ConnectionRecord,
  HandoffRecord,
} from "../../../src/server/connectors/ports.js";
import { ceremonyBackend } from "../doubles/ceremony-backend.js";
import { buildDefinition, buildProfile } from "../fixtures/builders.js";
import {
  human,
  memoryArtifactStore,
  memoryDefinitionStore,
} from "./harness.js";

/*
 * One provider adapter behind the real command service over the real state
 * ports (encrypted SQLite custody, hand-offs, effect journal, connections and
 * evidence). Only the approved binding and its definition are written by
 * hand, because the definition store is a port. A provider's own double
 * answers the adapter's requests.
 */

export type ProviderRigOptions = {
  adapter: ConnectorAdapter;
  binding: RuntimeBinding;
  configuration?: Record<string, string>;
  origin: string;
  /** The approved fetcher; a test may hold or change one answer. */
  fetch?: typeof fetch;
  /** The longest the service lets an adapter call run; its own default otherwise. */
  callTimeoutMs?: number;
};

export async function providerRig(t: TestContext, options: ProviderRigOptions) {
  const { store, ports } = await ceremonyBackend(t, { now: Date.now });
  const configured = options.configuration ?? {};
  const registry = new ConnectorAdapterRegistry();
  registry.register(options.adapter);
  const definitions = memoryDefinitionStore();
  /**
   * Every custody record written for a connection, so a test can find one
   * nothing names. What an adapter keeps for itself (its own access to the
   * broker) is stored under a name that is no connection, and is not listed.
   */
  const stored: string[] = [];
  const service = new ConnectorCommandService({
    registry,
    ports: {
      connections: ports.connections,
      evidence: ports.evidence,
      effects: ports.effects,
      handoffs: ports.handoffs,
      credentials: {
        ...ports.credentials,
        store: async (...args: Parameters<typeof ports.credentials.store>) => {
          const ref = await ports.credentials.store(...args);
          if (args[0].connectionRef.startsWith("connection:")) stored.push(ref);
          return ref;
        },
      },
      definitions,
      artifacts: memoryArtifactStore(),
    },
    configuration: () => ({
      read: async (name: string) => configured[name],
      present: async (names: readonly string[]) =>
        new Set(names.filter((name) => configured[name] !== undefined)),
      revision: async () => "cfg:1",
    }),
    policy: defaultConnectorPolicy({ store, loopbackFixtures: true }),
    fetch: options.fetch ?? ((input, init) => fetch(input, init)),
    origin: options.origin,
    importers: [],
    ...(options.callTimeoutMs === undefined
      ? {}
      : { callTimeoutMs: options.callTimeoutMs }),
  });
  const { binding } = options;
  const profileId = binding.profileId ?? "oauth-authorization-code";
  await definitions.putDefinition(
    binding.tenantId,
    buildDefinition({
      definitionRef: binding.definitionRef,
      display: {
        name: options.adapter.displayName,
        description: options.adapter.description,
        ecosystem: options.adapter.ecosystem,
        service: options.adapter.service,
      },
      authentication: [
        buildProfile("oauth-authorization-code", { id: profileId }),
      ],
      configuration: [],
      capabilities: [],
    }),
  );
  await definitions.putBinding(binding);
  const person: ActorContext = human();

  const record = async (connectionRef: string): Promise<ConnectionRecord> => {
    const found = await ports.connections.get(person, connectionRef);
    if (!found) throw new Error("no such connection");
    return found.record;
  };
  /** The hand-off as its own store holds it, private material included. */
  const handoff = async (handoffRef: string): Promise<HandoffRecord> => {
    const found = await ports.handoffs.present(person, handoffRef);
    if (!found) throw new Error("no such hand-off");
    return found;
  };
  /** Whether custody holds `ref` for this connection. */
  const held = async (connectionRef: string, ref: string) => {
    const connection = await record(connectionRef);
    return (
      (await ports.credentials.describe(
        {
          tenantId: connection.tenantId,
          ownerKind: connection.ownerKind,
          ownerId: connection.ownerId,
          connectionRef: connection.connectionRef,
          bindingRef: connection.bindingRef,
          custody: connection.custody,
        },
        ref,
      )) !== undefined
    );
  };
  /** Connects, and returns the connection and the hand-off that was issued. */
  const connect = async (intent: Record<string, unknown> = {}) => {
    const view = await service.connect(person, {
      bindingRef: binding.bindingRef,
      intent,
    });
    const { connectionRef } = view as { connectionRef: string };
    const summary = (await record(connectionRef)).handoff;
    if (!summary) throw new Error("connect issued no hand-off");
    return { connectionRef, handoff: await handoff(summary.handoffRef) };
  };
  return {
    service,
    ports,
    person,
    stored,
    record,
    handoff,
    held,
    connect,
  };
}

export type ProviderRig = Awaited<ReturnType<typeof providerRig>>;
