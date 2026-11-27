import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { ProfileRegistry } from '../dist/src/profiles.js';
import { webexIdToUuid } from '../dist/src/agent-auth.js';

const profiles = new ProfileRegistry(fileURLToPath(new URL('../profiles/', import.meta.url)));

test('profile selection: CAD variable beats queue, queue name matches, default otherwise', () => {
  assert.equal(profiles.select({ profileId: 'billing-retention', queueName: 'Support' }).id, 'billing-retention');
  assert.equal(profiles.select({ queueName: 'retention' }).id, 'billing-retention');
  assert.equal(profiles.select({ queueName: 'Support' }).id, 'general-support');
  assert.equal(profiles.select({ profileId: 'does-not-exist' }).id, 'general-support');
});

test('every profile schema is valid for OpenAI strict structured output', () => {
  const check = (schema, path) => {
    if (schema.type === 'object') {
      assert.equal(schema.additionalProperties, false, `${path}: additionalProperties must be false`);
      assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort(), `${path}: all properties must be required`);
      for (const [k, v] of Object.entries(schema.properties)) check(v, `${path}.${k}`);
    }
    if (schema.type === 'array') check(schema.items, `${path}[]`);
  };
  for (const p of profiles.list()) check(p.insightSchema, p.id);
});

test('Webex REST org ids decode to the uuid Media Forking uses', () => {
  const uuid = '0f3e2a1b-1111-2222-3333-444455556666';
  const restId = Buffer.from(`ciscospark://us/ORGANIZATION/${uuid}`).toString('base64');
  assert.equal(webexIdToUuid(restId), uuid);
  assert.equal(webexIdToUuid(uuid.toUpperCase()), uuid);
});
