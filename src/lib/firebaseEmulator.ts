export const DEFAULT_EMULATOR_PROJECT_ID = 'demo-naukrisync';
export const DEFAULT_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
export const DEFAULT_FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';

const DEMO_PROJECT_ID_PATTERN = /^demo-[a-z0-9-]+$/;
const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const ALLOWED_EMULATOR_MODES = new Set(['development', 'test']);

export interface EmulatorEnvInput {
  PROD?: boolean;
  MODE?: string;
  VITE_USE_FIREBASE_EMULATOR?: string;
  VITE_FIREBASE_EMULATOR_PROJECT_ID?: string;
  VITE_FIREBASE_AUTH_EMULATOR_HOST?: string;
  VITE_FIREBASE_FIRESTORE_EMULATOR_HOST?: string;
}

export interface DisabledEmulatorConfig {
  enabled: false;
  reason: 'production-build' | 'disallowed-mode' | 'flag-disabled';
}

export interface EnabledEmulatorConfig {
  enabled: true;
  projectId: string;
  authHost: string;
  authPort: number;
  authUrl: string;
  firestoreHost: string;
  firestorePort: number;
}

export type ResolvedEmulatorConfig = DisabledEmulatorConfig | EnabledEmulatorConfig;

export interface ParsedLoopbackEndpoint {
  host: string;
  port: number;
  url: string;
}

export function parseLoopbackEmulatorEndpoint(
  rawValue: string,
  label: string
): ParsedLoopbackEndpoint {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    throw new Error(`EMULATOR_CONFIG_INVALID: ${label} must not be empty.`);
  }

  let normalized = trimmed;
  if (/^https:\/\//i.test(normalized)) {
    throw new Error(`EMULATOR_CONFIG_INVALID: ${label} must use plain http loopback, not https.`);
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(normalized)) {
    if (!/^http:\/\//i.test(normalized)) {
      throw new Error(`EMULATOR_CONFIG_INVALID: ${label} must use http:// or host:port format.`);
    }
  } else {
    normalized = `http://${normalized}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error(`EMULATOR_CONFIG_INVALID: ${label} is not a valid host:port endpoint.`);
  }

  if (parsed.protocol !== 'http:') {
    throw new Error(`EMULATOR_CONFIG_INVALID: ${label} must use http://.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`EMULATOR_CONFIG_INVALID: ${label} must not contain credentials.`);
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new Error(`EMULATOR_CONFIG_INVALID: ${label} must not include a path, query, or hash.`);
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `EMULATOR_CONFIG_INVALID: ${label} host "${parsed.hostname}" is not a loopback address (allowed: 127.0.0.1, localhost).`
    );
  }

  if (!parsed.port || !/^\d+$/.test(parsed.port)) {
    throw new Error(`EMULATOR_CONFIG_INVALID: ${label} must specify an explicit numeric port.`);
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`EMULATOR_CONFIG_INVALID: ${label} port "${parsed.port}" must be between 1 and 65535.`);
  }

  return {
    host,
    port,
    url: `http://${host}:${port}`,
  };
}

export function resolveEmulatorConfig(env: EmulatorEnvInput): ResolvedEmulatorConfig {
  if (env.PROD === true) {
    return { enabled: false, reason: 'production-build' };
  }

  const mode = typeof env.MODE === 'string' ? env.MODE.trim() : '';
  if (!ALLOWED_EMULATOR_MODES.has(mode)) {
    return { enabled: false, reason: 'disallowed-mode' };
  }

  if (env.VITE_USE_FIREBASE_EMULATOR !== 'true') {
    return { enabled: false, reason: 'flag-disabled' };
  }

  const rawProjectId =
    typeof env.VITE_FIREBASE_EMULATOR_PROJECT_ID === 'string'
      ? env.VITE_FIREBASE_EMULATOR_PROJECT_ID.trim()
      : '';
  const projectId = rawProjectId || DEFAULT_EMULATOR_PROJECT_ID;
  if (!DEMO_PROJECT_ID_PATTERN.test(projectId)) {
    throw new Error(
      `EMULATOR_CONFIG_INVALID: Emulator projectId "${projectId}" must match /^demo-[a-z0-9-]+$/ to isolate tests from production.`
    );
  }

  const authRaw =
    typeof env.VITE_FIREBASE_AUTH_EMULATOR_HOST === 'string' &&
    env.VITE_FIREBASE_AUTH_EMULATOR_HOST.trim() !== ''
      ? env.VITE_FIREBASE_AUTH_EMULATOR_HOST
      : DEFAULT_AUTH_EMULATOR_HOST;
  const firestoreRaw =
    typeof env.VITE_FIREBASE_FIRESTORE_EMULATOR_HOST === 'string' &&
    env.VITE_FIREBASE_FIRESTORE_EMULATOR_HOST.trim() !== ''
      ? env.VITE_FIREBASE_FIRESTORE_EMULATOR_HOST
      : DEFAULT_FIRESTORE_EMULATOR_HOST;

  const authEndpoint = parseLoopbackEmulatorEndpoint(authRaw, 'VITE_FIREBASE_AUTH_EMULATOR_HOST');
  const firestoreEndpoint = parseLoopbackEmulatorEndpoint(
    firestoreRaw,
    'VITE_FIREBASE_FIRESTORE_EMULATOR_HOST'
  );

  return {
    enabled: true,
    projectId,
    authHost: authEndpoint.host,
    authPort: authEndpoint.port,
    authUrl: authEndpoint.url,
    firestoreHost: firestoreEndpoint.host,
    firestorePort: firestoreEndpoint.port,
  };
}
