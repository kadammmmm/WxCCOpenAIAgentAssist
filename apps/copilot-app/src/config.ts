// Runtime configuration for the copilot app.

const env = (name: string): string | undefined => {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
};

const DEFAULT_DESKTOP_ORIGINS = [
  'https://desktop.wxcc-us1.cisco.com',
  'https://desktop.wxcc-ca1.cisco.com',
  'https://desktop.wxcc-eu1.cisco.com',
  'https://desktop.wxcc-eu2.cisco.com',
  'https://desktop.wxcc-anz1.cisco.com',
  'https://desktop.wxcc-jp1.cisco.com',
  'https://desktop.wxcc-sg1.cisco.com',
];

export interface AppConfig {
  port: number;
  ingestSecret: string | undefined;
  agentAuthMode: 'webex' | 'insecure-dev';
  allowedOrgIds: string[];
  allowedWidgetOrigins: string[];
  webexApiBase: string;
  openai: {
    apiKey: string | undefined;
    baseUrl: string;
    insightModel: string;
    summaryModel: string;
    reasoningEffort: string | undefined;
  };
  profilesDir: string;
  widgetBundlePath: string;
}

export function loadConfig(): AppConfig {
  const agentAuthMode = env('AGENT_AUTH_MODE') === 'insecure-dev' ? 'insecure-dev' : 'webex';
  if (agentAuthMode === 'insecure-dev' && (env('RENDER') || env('NODE_ENV') === 'production')) {
    throw new Error('AGENT_AUTH_MODE=insecure-dev is only allowed for local development.');
  }
  return {
    port: Number(env('PORT') ?? 10000),
    ingestSecret: env('INGEST_SHARED_SECRET'),
    agentAuthMode,
    allowedOrgIds: (env('ALLOWED_ORG_IDS') ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    allowedWidgetOrigins: env('ALLOWED_WIDGET_ORIGINS')
      ? env('ALLOWED_WIDGET_ORIGINS')!.split(',').map((s) => s.trim()).filter(Boolean)
      : DEFAULT_DESKTOP_ORIGINS,
    webexApiBase: env('WEBEX_API_BASE') ?? 'https://webexapis.com/v1',
    openai: {
      apiKey: env('OPENAI_API_KEY'),
      baseUrl: env('OPENAI_BASE_URL') ?? 'https://api.openai.com/v1',
      insightModel: env('OPENAI_INSIGHT_MODEL') ?? 'gpt-5.4-mini',
      summaryModel: env('OPENAI_SUMMARY_MODEL') ?? env('OPENAI_INSIGHT_MODEL') ?? 'gpt-5.4-mini',
      reasoningEffort: env('OPENAI_REASONING_EFFORT') ?? 'low',
    },
    profilesDir: env('PROFILES_DIR') ?? new URL('../../profiles/', import.meta.url).pathname,
    widgetBundlePath: env('WIDGET_BUNDLE_PATH') ?? new URL('../../../widget/dist/wxcc-copilot.js', import.meta.url).pathname,
  };
}
