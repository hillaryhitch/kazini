import { loadConfig } from "./config.js";
import { buildServer } from "./server.js";

const config = loadConfig();
if (config.internalToken.length < 16) {
  console.error("KZ_INTERNAL_TOKEN must be set (>= 16 chars) for the connectors service");
  process.exit(1);
}

const { app, services } = await buildServer({ config });
const stats = services.registry.stats();
await app.listen({ port: config.port, host: config.host });
app.log.info({ ...stats, mpesaEnv: config.mpesaEnv, fakeLlm: config.fakeLlm }, "connectors service ready");

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    app.log.info({ sig }, "shutting down");
    app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
