/**
 * A ceremony in which a lost write can bring back what another step has spent.
 * The tests and the comparison with TLC both use it.
 */
import {
  defineCeremony,
  established,
  fact,
  invalidates,
  of,
  operator,
  unsure,
  type Ceremony,
} from "../../src/kernel/index.js";
import { unchecked } from "./support.js";

const seen = (description: string) =>
  fact({
    description,
    value: of<string>(),
    observable: true,
    discoverable: true,
  });

/**
 * Buying a pass gives a voucher too, and its permit is only in the reply. With
 * the reply lost the run takes the longer way and spends the voucher that was
 * there. If the booking then turns out to be gone, it needs a voucher again.
 */
export const vouchers = defineCeremony({
  id: "vouchers",
  title: "vouchers",
  facts: {
    voucher: seen("A voucher is held."),
    permit: fact({ description: "The permit is held.", value: of<string>() }),
    booked: { ...seen("The place is booked."), volatile: true },
    delivered: seen("The delivery is ordered."),
  },
  operators: {
    buyPass: operator({
      description: "Buy a pass, which comes with a voucher.",
      establishes: ["voucher", "permit"],
      actor: "machine",
      idempotent: false,
      attempts: 1,
      outcomes: {
        bought: established(),
        lost: unsure({ description: "No reply." }),
      },
    }),
    bookWithPermit: operator({
      description: "Book with the permit.",
      requires: ["permit"],
      establishes: ["booked"],
      actor: "machine",
      idempotent: true,
      outcomes: { booked: established() },
    }),
    bookWithVoucher: operator({
      description: "Book by spending the voucher.",
      requires: ["voucher"],
      consumes: ["voucher"],
      establishes: ["booked"],
      actor: "machine",
      idempotent: true,
      cost: 9,
      outcomes: {
        booked: established(),
        used: invalidates(["voucher"], { description: "It was used." }),
      },
    }),
    buyVoucher: operator({
      description: "Buy a voucher.",
      establishes: ["voucher"],
      actor: "machine",
      idempotent: false,
      cost: 20,
      outcomes: { bought: established() },
    }),
    deliver: operator({
      description: "Order the delivery for the booking.",
      requires: ["booked"],
      establishes: ["delivered"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        ordered: established(),
        cancelled: invalidates(["booked"], { description: "No booking." }),
      },
    }),
  },
  goal: ["delivered"],
}) as unknown as Ceremony;

/** The pass is bought by a person, who can be asked twice, and the voucher is spent. */
export const byHand = (idempotent: boolean, attempts: number): Ceremony => {
  const { buyPass, bookWithVoucher, buyVoucher, deliver } = vouchers.operators;
  return unchecked({
    ...vouchers,
    operators: {
      buyPass: { ...buyPass!, actor: "human", idempotent, attempts },
      bookWithVoucher: { ...bookWithVoucher!, requires: ["voucher", "permit"] },
      buyVoucher: buyVoucher!,
      deliver: deliver!,
    },
  });
};
