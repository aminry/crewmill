// Tests of the project hook contract exercise explicit file mappings, path
// patterns and exact issue labels from a reviewed checkout.
import process from 'node:process';

process.stdout.write(
  JSON.stringify({
    version: 1,
    testFiles: { 'apps/web/e2e/local/share.spec.ts': ['sharing'] },
    jobs: { 'Service shard (2)': ['service'], 'Web shard': ['web'] },
    ignorePaths: ['docs/**', '*.md'],
    areas: {
      web: { paths: ['apps/web/**'], labels: ['epic:web', 'area:web'] },
      sharing: { paths: ['src/sharing/**'], labels: ['epic:sharing'] },
      service: { paths: ['services/**'], labels: ['epic:service'] },
    },
  }),
);
