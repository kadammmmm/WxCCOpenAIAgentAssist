// Loads Use Case Profiles from JSON files and picks one per interaction.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { UseCaseProfile } from './types.js';

export class ProfileRegistry {
  private readonly profiles = new Map<string, UseCaseProfile>();
  private defaultId: string | undefined;

  constructor(dir: string) {
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
      const profile = JSON.parse(readFileSync(join(dir, file), 'utf8')) as UseCaseProfile;
      validate(profile, file);
      if (this.profiles.has(profile.id)) throw new Error(`Duplicate profile id "${profile.id}" in ${file}`);
      this.profiles.set(profile.id, profile);
      if (profile.match?.default) this.defaultId = profile.id;
    }
    if (this.profiles.size === 0) throw new Error(`No profiles found in ${dir}`);
    this.defaultId ??= this.profiles.keys().next().value;
  }

  list(): UseCaseProfile[] {
    return [...this.profiles.values()];
  }

  get(id: string): UseCaseProfile | undefined {
    return this.profiles.get(id);
  }

  /** Explicit profile id (from a CAD variable) wins, then queue id, then queue name, then the default. */
  select(hint: { profileId?: string; queueId?: string; queueName?: string }): UseCaseProfile {
    if (hint.profileId && this.profiles.has(hint.profileId)) return this.profiles.get(hint.profileId)!;
    for (const profile of this.profiles.values()) {
      if (hint.queueId && profile.match?.queueIds?.includes(hint.queueId)) return profile;
    }
    const name = hint.queueName?.toLowerCase();
    for (const profile of this.profiles.values()) {
      if (name && profile.match?.queueNames?.some((n) => n.toLowerCase() === name)) return profile;
    }
    return this.profiles.get(this.defaultId!)!;
  }
}

function validate(p: UseCaseProfile, file: string): void {
  const fail = (msg: string) => {
    throw new Error(`Invalid profile ${file}: ${msg}`);
  };
  if (!p.id || !/^[a-z0-9-]+$/.test(p.id)) fail('id must be lowercase letters, digits and dashes');
  if (!p.name) fail('name is required');
  if (!p.instructions) fail('instructions is required');
  if (!Array.isArray(p.triggerOn) || p.triggerOn.length === 0) fail('triggerOn must list CALLER and/or AGENT');
  if (p.insightSchema?.type !== 'object') fail('insightSchema must be a JSON Schema object');
}
