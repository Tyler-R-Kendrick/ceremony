import kernel from "./stryker.kernel.config.mjs";

/*
 * Mutation over the kernel on a store: the journal of a run, its vault and what
 * wakes it. The threshold, the workers, the time a mutant has and the parts that
 * KERNEL_MUTANTS names are those of stryker.kernel.config.mjs.
 *
 * It is a profile of its own because these tests open databases. The kernel's
 * open none, and no mutant of the kernel waits for one of these.
 *
 * `lapsed` and `lease-minutes` are left out: they wait minutes for real leases
 * to end, once for every mutant that nothing else kills. Leaving a test out can
 * only let a mutant live. CI runs both in the job kernel-store.
 *
 * The tests are named by one pattern and not file by file, because the first
 * file that a profile names has no limit of its own (scripts/stryker-fast-first.mjs).
 * No file here ends a mutant that loops for ever by itself, so each needs one.
 */
export default {
  ...kernel,
  mutate: [
    "src/kernel/store/journal.ts",
    "src/kernel/store/vault.ts",
    "src/kernel/store/wakes.ts",
  ],
  tap: {
    ...kernel.tap,
    testFiles: ["tests/kernel-store/!(lapsed|lease-minutes).test.ts"],
  },
  jsonReporter: { fileName: "artifacts/kernel-store-mutation/mutation.json" },
  htmlReporter: { fileName: "artifacts/kernel-store-mutation/index.html" },
};
