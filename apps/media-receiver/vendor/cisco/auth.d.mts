import type { Metadata } from '@grpc/grpc-js';

export interface VerifierConfig {
  issuers: string[];
  audience: string;
  subject: string;
  orgId: string;
  datasourceUrl: string;
  schemaId: string;
}

export function createVerifier(
  config: VerifierConfig,
  jwksOptions?: Record<string, unknown>,
): (metadata: Metadata) => Promise<Record<string, unknown>>;
