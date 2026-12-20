export { default as fc } from 'fast-check';

// Keep the default browser workload repeatable. A failing fast-check report
// includes the seed and the path to its smallest counterexample.
export function cases(numRuns: number) {
  const seed = Number(process.env.FC_SEED ?? 20261219);
  if (!Number.isSafeInteger(seed)) throw Error('FC_SEED must be an integer');
  return { seed, numRuns, path: process.env.FC_PATH ?? '' };
}
