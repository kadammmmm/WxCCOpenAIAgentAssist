// Runtime configuration, read once at startup from environment variables.

export interface ReceiverConfig {
  port: number;
  tls?: { certFile: string; keyFile: string };
  devInsecureAuth: boolean;
  auth?: {
    issuers: string[];
    audience: string;
    subject: string;
    orgId: string;
    datasourceUrl: string;
    schemaId: string;
  };
  openai: {
    apiKey: string | undefined;
    realtimeUrl: string;
    transcribeModel: string;
    language: string | undefined;
    prompt: string | undefined;
  };
  copilot: {
    ingestUrl: string | undefined;
    sharedSecret: string | undefined;
  };
}

const env = (name: string): string | undefined => {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
};

export function loadConfig(): ReceiverConfig {
  const devInsecureAuth = env('DEV_INSECURE_AUTH') === 'true';
  if (devInsecureAuth && (env('FLY_APP_NAME') || env('NODE_ENV') === 'production')) {
    throw new Error('DEV_INSECURE_AUTH is only allowed for local development.');
  }

  const authNames = [
    'JWS_ISSUERS',
    'JWS_AUDIENCE',
    'JWS_SUBJECT',
    'CUSTOMER_ORG_ID',
    'MEDIA_FORKING_SCHEMA_ID',
    'DATASOURCE_URL',
  ] as const;
  const missing = authNames.filter((name) => !env(name));
  let auth: ReceiverConfig['auth'];
  if (missing.length === 0) {
    auth = {
      issuers: env('JWS_ISSUERS')!
        .split(',')
        .map((issuer) => issuer.trim())
        .filter(Boolean),
      audience: env('JWS_AUDIENCE')!,
      subject: env('JWS_SUBJECT')!,
      orgId: env('CUSTOMER_ORG_ID')!,
      datasourceUrl: env('DATASOURCE_URL')!,
      schemaId: env('MEDIA_FORKING_SCHEMA_ID')!,
    };
  } else if (!devInsecureAuth) {
    // Start anyway so health checks and deploys work, but reject every media stream.
    console.warn(
      JSON.stringify({ event: 'auth_not_configured', missing, effect: 'all media streams rejected' }),
    );
  }

  const certFile = env('TLS_CERT_FILE');
  const keyFile = env('TLS_KEY_FILE');

  return {
    port: Number(env('PORT') ?? 8080),
    tls: certFile && keyFile ? { certFile, keyFile } : undefined,
    devInsecureAuth,
    auth,
    openai: {
      apiKey: env('OPENAI_API_KEY'),
      realtimeUrl: env('OPENAI_REALTIME_URL') ?? 'wss://api.openai.com/v1/realtime?intent=transcription',
      transcribeModel: env('OPENAI_TRANSCRIBE_MODEL') ?? 'gpt-live-transcribe',
      language: env('TRANSCRIPTION_LANGUAGE') ?? 'en',
      prompt: env('TRANSCRIPTION_PROMPT'),
    },
    copilot: {
      ingestUrl: env('COPILOT_INGEST_URL'),
      sharedSecret: env('INGEST_SHARED_SECRET'),
    },
  };
}
