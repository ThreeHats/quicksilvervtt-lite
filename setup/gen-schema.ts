// Writes foundry-config.schema.json from CONFIG_SCHEMA. A test fails when the
// committed file and the object differ, thus run `pnpm run schema` after a change.

import { writeFileSync } from 'fs';
import { join } from 'path';
import { CONFIG_SCHEMA } from './schema';

export const SCHEMA_FILE = join(__dirname, '..', 'foundry-config.schema.json');

export function renderSchema(): string {
  return JSON.stringify(CONFIG_SCHEMA, null, 2) + '\n';
}

if (require.main === module) {
  writeFileSync(SCHEMA_FILE, renderSchema());
  console.log(`Wrote ${SCHEMA_FILE}`);
}
