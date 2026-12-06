// One-off: rewrite the agent key store encrypted (needs AGENT_KEYS_PASSPHRASE). Prints no keys.
import { AGENT_KEYS_FILE, migrateAgentKeys } from "../agent/src/agent-keys.js";

try {
  const n = await migrateAgentKeys();
  console.log(`done: ${AGENT_KEYS_FILE} encrypted (${n} agents)`);
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
