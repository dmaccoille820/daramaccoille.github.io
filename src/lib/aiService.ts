import { GoogleGenAI, Type } from '@google/genai';
import { GoogleAuth } from 'google-auth-library';

export type AIAuthMode = 'vertex-credentials' | 'vertex-adc' | 'api-key' | 'none';

export interface ParsedServiceAccountCredentials {
  type?: string;
  project_id?: string;
  private_key_id?: string;
  private_key?: string;
  client_email?: string;
  client_id?: string;
  [key: string]: unknown;
}

export interface AIClientResolution {
  ai: GoogleGenAI | null;
  mode: AIAuthMode;
  project?: string;
  location?: string;
  clientEmail?: string;
  credentials?: ParsedServiceAccountCredentials;
  configError?: string;
}

export interface AIConnectionStatus {
  ok: boolean;
  mode: AIAuthMode;
  project?: string;
  location?: string;
  clientEmail?: string;
  models?: { name: string; displayName?: string }[];
  count?: number;
  status?: number;
  error?: string;
}

export const PRIMARY_AI_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash',
] as const;

/**
 * Resolves a Gemini Developer API key from an explicit override or environment variables.
 */
export function getGeminiApiKey(customKey?: string): string {
  if (customKey === 'SKIP_GEMINI') return '';
  const key =
    customKey ||
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    process.env.GOOGLE_GENAI_API_KEY ||
    process.env.GEMINI_API ||
    '';
  return key.trim();
}

/**
 * Parses GOOGLE_CREDENTIALS from env (raw JSON, Base64-encoded JSON, or double-stringified JSON)
 * and reconstructs the RSA private key PEM for OpenSSL 3.0 / Vercel compatibility.
 */
export function parseGoogleCredentials(rawInput = process.env.GOOGLE_CREDENTIALS): {
  credentials?: ParsedServiceAccountCredentials;
  error?: string;
} {
  if (!rawInput || !rawInput.trim()) {
    return {};
  }

  try {
    let raw = rawInput.trim();

    // 1. Support Base64-encoded JSON if provided
    if (!raw.startsWith('{') && !raw.startsWith('"')) {
      try {
        const decoded = Buffer.from(raw, 'base64').toString('utf8').trim();
        if (decoded.startsWith('{')) {
          raw = decoded;
        }
      } catch {
        // Not valid base64; continue with original string
      }
    }

    // 2. Handle double-stringified JSON (common when copying into Vercel UI)
    if (raw.startsWith('"') && raw.endsWith('"')) {
      raw = JSON.parse(raw);
    }

    const creds = (typeof raw === 'string' ? JSON.parse(raw) : raw) as ParsedServiceAccountCredentials;
    if (!creds || typeof creds !== 'object' || !creds.client_email || !creds.private_key) {
      return {
        error: 'GOOGLE_CREDENTIALS JSON is missing required fields (client_email or private_key).',
      };
    }

    // 3. Bulletproof PEM reconstruction for OpenSSL 3.0 (Node 18+/20+ on Vercel)
    if (creds.private_key) {
      let key = String(creds.private_key);
      key = key.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\r\n/g, '\n');

      const header = '-----BEGIN PRIVATE KEY-----';
      const footer = '-----END PRIVATE KEY-----';
      if (key.includes(header) && key.includes(footer)) {
        const body = key.replace(header, '').replace(footer, '').replace(/\s+/g, '');
        const formattedBody = body.match(/.{1,64}/g)?.join('\n') || body;
        key = `${header}\n${formattedBody}\n${footer}\n`;
      }
      creds.private_key = key;
    }

    return { credentials: creds };
  } catch (err) {
    return {
      error: `Failed to parse GOOGLE_CREDENTIALS: ${(err as Error).message}`,
    };
  }
}

/**
 * Resolves the active GoogleGenAI client.
 * Priority:
 *  1. Explicit user-provided API key (from Teacher UI override)
 *  2. Google Cloud Service Account via GOOGLE_CREDENTIALS (Vertex AI - edumark-ai workflow)
 *  3. Environment Gemini API key (GEMINI_API_KEY, etc.)
 *  4. Local Google Cloud ADC when GOOGLE_CLOUD_PROJECT is set outside Vercel
 */
export function resolveAIClient(customApiKey?: string): AIClientResolution {
  if (customApiKey === 'SKIP_GEMINI') {
    return { ai: null, mode: 'none' };
  }

  const trimmedCustomKey = customApiKey?.trim();
  if (trimmedCustomKey) {
    return {
      ai: new GoogleGenAI({ apiKey: trimmedCustomKey }),
      mode: 'api-key',
    };
  }

  // Prefer Vertex AI Service Account credentials (GOOGLE_CREDENTIALS)
  if (process.env.GOOGLE_CREDENTIALS?.trim()) {
    const { credentials, error } = parseGoogleCredentials(process.env.GOOGLE_CREDENTIALS);
    if (error || !credentials) {
      return {
        ai: null,
        mode: 'none',
        configError: error || 'Invalid GOOGLE_CREDENTIALS environment variable.',
      };
    }

    const project =
      process.env.GOOGLE_CLOUD_PROJECT?.trim() || credentials.project_id?.trim() || '';
    const location = process.env.GOOGLE_CLOUD_LOCATION?.trim() || 'us-central1';

    if (!project) {
      return {
        ai: null,
        mode: 'none',
        configError:
          'GOOGLE_CREDENTIALS is set, but GOOGLE_CLOUD_PROJECT is missing (and project_id was not found in the JSON).',
      };
    }

    const ai = new GoogleGenAI({
      vertexai: true,
      project,
      location,
      googleAuthOptions: {
        credentials,
        scopes: ['https://www.googleapis.com/auth/cloud-platform'],
      },
    });

    return {
      ai,
      mode: 'vertex-credentials',
      project,
      location,
      clientEmail: credentials.client_email,
      credentials,
    };
  }

  // Fallback to Gemini Developer API key env var
  const envApiKey = getGeminiApiKey();
  if (envApiKey) {
    return {
      ai: new GoogleGenAI({ apiKey: envApiKey }),
      mode: 'api-key',
    };
  }

  // Local ADC fallback (e.g. `gcloud auth application-default login`) when running locally
  const localProject = process.env.GOOGLE_CLOUD_PROJECT?.trim();
  if (localProject && !process.env.VERCEL) {
    const location = process.env.GOOGLE_CLOUD_LOCATION?.trim() || 'us-central1';
    return {
      ai: new GoogleGenAI({
        vertexai: true,
        project: localProject,
        location,
        googleAuthOptions: {
          scopes: ['https://www.googleapis.com/auth/cloud-platform'],
        },
      }),
      mode: 'vertex-adc',
      project: localProject,
      location,
    };
  }

  return { ai: null, mode: 'none' };
}

function getErrorString(error: unknown): string {
  if (!error) return '';
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/**
 * Detects rate limit / quota exhaustion errors (429 / RESOURCE_EXHAUSTED).
 */
export function isRateLimitedError(error: unknown): boolean {
  if (!error) return false;
  const errObj = error as { status?: number; code?: number; error?: { code?: number; status?: string } };
  if (errObj.status === 429 || errObj.code === 429) return true;
  if (errObj.error?.code === 429 || errObj.error?.status === 'RESOURCE_EXHAUSTED') return true;
  const str = getErrorString(error);
  return /429|resource_exhausted|quota|too many requests/i.test(str);
}

/**
 * Detects transient errors eligible for exponential backoff retry (429, 503, 504, network timeouts).
 */
export function isRetryableAIError(error: unknown): boolean {
  if (isRateLimitedError(error)) return true;
  const errObj = error as { status?: number; code?: number };
  if (errObj?.status === 503 || errObj?.status === 504 || errObj?.status === 500) return true;
  const lower = getErrorString(error).toLowerCase();
  return (
    lower.includes('503') ||
    lower.includes('504') ||
    lower.includes('overloaded') ||
    lower.includes('temporarily unavailable') ||
    lower.includes('service unavailable') ||
    lower.includes('gateway timeout') ||
    lower.includes('deadline exceeded') ||
    lower.includes('timed out') ||
    lower.includes('fetch failed') ||
    lower.includes('econnreset') ||
    lower.includes('etimedout')
  );
}

/**
 * Detects authentication, permission, or billing configuration errors that must not be silently swallowed.
 */
export function isAuthOrConfigError(error: unknown): boolean {
  const errObj = error as { status?: number; code?: number };
  if (errObj?.status === 401 || errObj?.status === 403) return true;
  const lower = getErrorString(error).toLowerCase();
  return (
    lower.includes('api_key') ||
    lower.includes('api key') ||
    lower.includes('permission_denied') ||
    lower.includes('unauthenticated') ||
    lower.includes('unauthorized') ||
    lower.includes('could not load the default credentials') ||
    lower.includes('google_credentials') ||
    lower.includes('google_cloud_project') ||
    lower.includes('invalid_grant') ||
    lower.includes('blocked') ||
    lower.includes('403') ||
    lower.includes('401') ||
    lower.includes('no ai credentials')
  );
}

/**
 * Detects model-not-found errors so we can fall back to the next supported Gemini model.
 */
export function isModelNotFoundError(error: unknown): boolean {
  const errObj = error as { status?: number };
  if (errObj?.status === 404) return true;
  const lower = getErrorString(error).toLowerCase();
  return lower.includes('404') || lower.includes('not found') || lower.includes('not supported');
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Executes an AI call with automatic retry and exponential backoff + jitter.
 */
export async function callWithRetry<T>(
  fn: () => Promise<T>,
  retries = 2,
  baseDelay = process.env.NODE_ENV === 'test' ? 10 : 1500,
  factor = 2
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (error: unknown) {
      attempt++;
      if (attempt > retries || !isRetryableAIError(error)) {
        throw error;
      }
      const jitter = Math.random() * 600;
      const delay = baseDelay * Math.pow(factor, attempt - 1) + jitter;
      console.warn(
        `[AI Service] Transient/rate-limit error. Retrying attempt ${attempt}/${retries} in ${Math.round(delay)}ms:`,
        getErrorString(error)
      );
      await wait(delay);
    }
  }
}

/**
 * Strips accidental markdown code fences from JSON responses.
 */
export function cleanJsonResponse(rawText: string): string {
  const trimmed = rawText.trim();
  if (trimmed.startsWith('```')) {
    return trimmed
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
  }
  return trimmed;
}

/**
 * Produces a clean, actionable error message for the UI and API responses.
 */
export function formatAIError(error: unknown): {
  message: string;
  statusCode: number;
  category: 'auth' | 'rate_limit' | 'timeout' | 'parse' | 'unknown';
} {
  const raw = getErrorString(error) || 'Unknown AI service error.';

  if (isAuthOrConfigError(error)) {
    return {
      message: `AI Authentication / Configuration Error: ${raw}`,
      statusCode: 401,
      category: 'auth',
    };
  }
  if (isRateLimitedError(error)) {
    return {
      message: `AI Rate Limit / Quota Reached (429): ${raw}. Please wait a moment and retry, or use the Curriculum Engine.`,
      statusCode: 429,
      category: 'rate_limit',
    };
  }
  if (
    raw.toLowerCase().includes('503') ||
    raw.toLowerCase().includes('504') ||
    raw.toLowerCase().includes('timed out') ||
    raw.toLowerCase().includes('overloaded')
  ) {
    return {
      message: raw,
      statusCode: 503,
      category: 'timeout',
    };
  }
  if (raw.includes('JSON Parse Error') || raw.includes('MAX_TOKENS')) {
    return {
      message: raw,
      statusCode: 502,
      category: 'parse',
    };
  }
  return {
    message: raw,
    statusCode: 500,
    category: 'unknown',
  };
}

export const jeopardyRoundSchema = {
  type: Type.OBJECT,
  properties: {
    roundNumber: { type: Type.INTEGER },
    name_en: { type: Type.STRING },
    name_ga: { type: Type.STRING },
    categories: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name_en: { type: Type.STRING },
          name_ga: { type: Type.STRING },
          questions: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                points: { type: Type.INTEGER },
                clue_en: { type: Type.STRING },
                clue_ga: { type: Type.STRING },
                answer_en: { type: Type.STRING },
                answer_ga: { type: Type.STRING },
                explanation_en: { type: Type.STRING },
                explanation_ga: { type: Type.STRING },
              },
              required: ['points', 'clue_en', 'clue_ga', 'answer_en', 'answer_ga'],
            },
          },
        },
        required: ['name_en', 'name_ga', 'questions'],
      },
    },
  },
  required: ['roundNumber', 'name_en', 'name_ga', 'categories'],
};

function supportsThinkingBudget(modelName: string): boolean {
  return modelName.startsWith('gemini-2.5-');
}

/**
 * Generates structured JSON for a single Jeopardy round using @google/genai with model fallback & retry backoff.
 */
export async function generateStructuredRoundJson(
  ai: GoogleGenAI,
  prompt: string,
  roundIndex: number,
  onProgress?: (stage: string) => void
): Promise<Record<string, unknown>> {
  const PER_CALL_TIMEOUT_MS = 28000;
  let lastError: unknown = null;

  for (const modelName of PRIMARY_AI_MODELS) {
    try {
      return await callWithRetry(async () => {
        console.log(`[AI Service] Round ${roundIndex + 1} — calling ${modelName}`);
        onProgress?.(`Round ${roundIndex + 1}: contacting ${modelName}...`);

        const response = await Promise.race([
          ai.models.generateContent({
            model: modelName,
            contents: prompt,
            config: {
              temperature: 0.25,
              responseMimeType: 'application/json',
              responseSchema: jeopardyRoundSchema,
              maxOutputTokens: 16384,
              // Disable thinking on 2.5 models so thinking tokens don't eat into output tokens or Vercel timeout
              ...(supportsThinkingBudget(modelName)
                ? { thinkingConfig: { thinkingBudget: 0 } }
                : {}),
            },
          }),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error(`Round ${roundIndex + 1} timed out after 28s on ${modelName}`)),
              PER_CALL_TIMEOUT_MS
            )
          ),
        ]);

        const finishReason = response.candidates?.[0]?.finishReason;
        const text = response.text?.trim();
        if (!text) {
          throw new Error(
            `Empty response returned from ${modelName} for round ${roundIndex + 1} (finishReason: ${finishReason || 'unknown'}).`
          );
        }

        const cleanJson = cleanJsonResponse(text);
        try {
          return JSON.parse(cleanJson) as Record<string, unknown>;
        } catch (parseErr) {
          throw new Error(
            `JSON Parse Error on ${modelName} (finishReason: ${finishReason || 'unknown'}, length: ${cleanJson.length}): ${(parseErr as Error).message}`
          );
        }
      }, 2);
    } catch (err) {
      lastError = err;
      const msg = getErrorString(err);
      console.warn(
        `[AI Service] Round ${roundIndex + 1} failed on ${modelName}:`,
        msg
      );

      if (isAuthOrConfigError(err)) {
        throw err;
      }

      if (
        isModelNotFoundError(err) ||
        isRetryableAIError(err) ||
        msg.includes('JSON Parse Error') ||
        msg.includes('Empty response')
      ) {
        continue;
      }

      throw err;
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(getErrorString(lastError) || `All Gemini models failed for round ${roundIndex + 1}`);
}

/**
 * Verifies the active AI connection (Vertex AI via GOOGLE_CREDENTIALS / ADC or Gemini API key).
 */
export async function checkAIConnection(customApiKey?: string): Promise<AIConnectionStatus> {
  const resolved = resolveAIClient(customApiKey);

  if (!resolved.ai) {
    return {
      ok: false,
      mode: resolved.mode,
      error:
        resolved.configError ||
        'No AI credentials configured. Set GOOGLE_CREDENTIALS + GOOGLE_CLOUD_PROJECT (Vertex AI) or GEMINI_API_KEY in Vercel, or paste an API key below.',
    };
  }

  if (resolved.mode === 'vertex-credentials' || resolved.mode === 'vertex-adc') {
    try {
      // First verify OAuth token acquisition using google-auth-library
      const auth = new GoogleAuth({
        scopes: ['https://www.googleapis.com/auth/cloud-platform'],
        ...(resolved.credentials ? { credentials: resolved.credentials } : {}),
      });
      const authClient = await auth.getClient();
      const tokenResponse = await authClient.getAccessToken();
      if (!tokenResponse?.token) {
        return {
          ok: false,
          mode: resolved.mode,
          project: resolved.project,
          location: resolved.location,
          clientEmail: resolved.clientEmail,
          error: 'GoogleAuth succeeded but returned an empty access token.',
        };
      }

      // Verify Vertex AI generateContent works on gemini-2.5-flash
      await callWithRetry(
        () =>
          resolved.ai!.models.generateContent({
            model: PRIMARY_AI_MODELS[0],
            contents: 'Reply with OK',
            config: {
              temperature: 0,
              maxOutputTokens: 32,
              thinkingConfig: { thinkingBudget: 0 },
            },
          }),
        1,
        1000
      );

      return {
        ok: true,
        mode: resolved.mode,
        project: resolved.project,
        location: resolved.location,
        clientEmail: resolved.clientEmail,
        count: PRIMARY_AI_MODELS.length,
        models: PRIMARY_AI_MODELS.map((name) => ({ name, displayName: `Vertex AI (${name})` })),
      };
    } catch (err) {
      const formatted = formatAIError(err);
      return {
        ok: false,
        mode: resolved.mode,
        project: resolved.project,
        location: resolved.location,
        clientEmail: resolved.clientEmail,
        status: formatted.statusCode,
        error: formatted.message,
      };
    }
  }

  // API key mode: query Google AI Studio ModelService directly
  const apiKey = getGeminiApiKey(customApiKey);
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`);
    const data = await res.json();

    if (!res.ok) {
      return {
        ok: false,
        mode: 'api-key',
        status: res.status,
        error: data.error?.message || `Google API returned status ${res.status}`,
      };
    }

    const models = (data.models || [])
      .filter((m: { supportedGenerationMethods?: string[] }) =>
        m.supportedGenerationMethods?.includes('generateContent')
      )
      .map((m: { name: string; displayName?: string }) => ({
        name: m.name.replace(/^models\//, ''),
        displayName: m.displayName,
      }));

    return {
      ok: true,
      mode: 'api-key',
      count: models.length,
      models,
    };
  } catch (err) {
    return {
      ok: false,
      mode: 'api-key',
      error: (err as Error).message,
    };
  }
}
