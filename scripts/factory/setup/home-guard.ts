// The guard that keeps a test off the real factory home (log.ts
// `refuseRealFactoryHome`), for the setup engine and its state file. log.ts
// loads the project's settings, which a first install from a fresh clone does
// not have yet, so it is loaded only under Vitest: everywhere else the guard
// does nothing anyway.

export type HomeGuard = (path: string) => void;

export async function realHomeGuard(
  env: NodeJS.ProcessEnv = process.env,
): Promise<HomeGuard> {
  if (!env.VITEST && !process.env.VITEST) return () => {};
  const { refuseRealFactoryHome } = await import('../log.ts');
  return (path) => refuseRealFactoryHome(path, env);
}
