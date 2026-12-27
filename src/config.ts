import { randomBytes } from 'node:crypto';

const env = process.env;

export const config = {
  port: Number(env.PORT ?? 3000),
  databaseUrl: env.DATABASE_URL ?? 'postgres://tomato:tomato@localhost:55432/tomato',
  redisUrl: env.REDIS_URL ?? 'redis://localhost:56379',
  // A random fallback is safer than a known default: anyone could forge tokens
  // with a secret that is written in a public repo. The cost is that tokens stop
  // working after a restart, so /health reports when the fallback is in use.
  jwtSecret: env.JWT_SECRET || randomBytes(32).toString('hex'),
  jwtSecretIsSet: Boolean(env.JWT_SECRET),
  webhookSecret: env.PAYMENT_WEBHOOK_SECRET || env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  evalHooksEnabled: env.EVAL_HOOKS_ENABLED === 'true',
  adminEmail: env.ADMIN_EMAIL,
  adminPassword: env.ADMIN_PASSWORD,
  llmApiKey: env.LLM_API_KEY,
  llmModel: env.LLM_MODEL || 'gpt-4.1-mini',
  offerSeconds: 30,
  offlineSeconds: 60,
  takeBackSeconds: 300, // how long a rider may be offline before an order is taken back
  searchRadiusKm: 5,
};
