module.exports = {
  forbidden: [
    {
      name: 'domain-independent', severity: 'error',
      from: { path: '^src/domain/' },
      to: { path: '^(src/(application|adapters)/|src/(app|config|main)\\.[cm]?[jt]sx?$|node_modules/(fastify|pg|amqplib|@opentelemetry)/|node_modules/\\.pnpm/[^/]+/node_modules/(fastify|pg|amqplib|@opentelemetry)/)' },
    },
    {
      name: 'application-independent', severity: 'error',
      from: { path: '^src/application/' },
      to: { path: '^(src/adapters/|src/(app|config|main)\\.[cm]?[jt]sx?$|node_modules/(fastify|pg|amqplib|@opentelemetry)/|node_modules/\\.pnpm/[^/]+/node_modules/(fastify|pg|amqplib|@opentelemetry)/)' },
    },
    {
      name: 'inbound-independent-of-outbound', severity: 'error',
      from: { path: '^src/adapters/inbound/' }, to: { path: '^src/adapters/outbound/' },
    },
    { name: 'no-circular-dependencies', severity: 'error', from: {}, to: { circular: true } },
  ],
  options: { preserveSymlinks: true, tsPreCompilationDeps: true, doNotFollow: { path: 'node_modules' } },
};
