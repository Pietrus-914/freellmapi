import type { ChatCompletionChunk, ChatCompletionResponse } from '@freellmapi/shared/types.js';
import { BaseProvider, providerHttpError, type KeyValidationResult } from './base.js';

export const ELEVENLABS_BASE_URL = 'https://api.elevenlabs.io/v1';

/** ElevenLabs is TTS-only here. Synthesis is dispatched by services/media.ts;
 * registration provides credential management, not a fake chat API. */
export class ElevenLabsProvider extends BaseProvider {
  readonly platform = 'elevenlabs' as const;
  readonly name = 'ElevenLabs';
  readonly supportsChat = false;
  override get apiBaseUrl(): string { return ELEVENLABS_BASE_URL; }

  // Reading the subscription spends no credits.
  async validateKey(apiKey: string): Promise<KeyValidationResult> {
    const response = await this.fetchWithTimeout(`${ELEVENLABS_BASE_URL}/user/subscription`, {
      method: 'GET',
      headers: { 'xi-api-key': apiKey },
    });
    if (!response.ok && ![401, 403].includes(response.status)) {
      throw providerHttpError(response, 'ElevenLabs key validation is temporarily inconclusive');
    }
    return this.validationResult(response);
  }

  async chatCompletion(): Promise<ChatCompletionResponse> {
    throw Object.assign(new Error('ElevenLabs supports /v1/audio/speech, not chat completions'), { status: 400 });
  }

  // An unsupported operation must reject before yielding any stream data.
  // eslint-disable-next-line require-yield
  async *streamChatCompletion(): AsyncGenerator<ChatCompletionChunk> {
    throw Object.assign(new Error('ElevenLabs supports /v1/audio/speech, not chat completions'), { status: 400 });
  }
}

export interface ElevenLabsCredits { used: number; limit: number; resetsAt: string | null }

/** The account's monthly credits, as ElevenLabs itself reports them. Null when
 * the key cannot read them or the service does not answer. */
export async function fetchElevenLabsCredits(apiKey: string): Promise<ElevenLabsCredits | null> {
  try {
    const r = await fetch(`${ELEVENLABS_BASE_URL}/user/subscription`, {
      headers: { 'xi-api-key': apiKey },
      signal: AbortSignal.timeout(5_000),
    });
    if (!r.ok) return null;
    const j = await r.json() as { character_count?: unknown; character_limit?: unknown; next_character_count_reset_unix?: unknown };
    if (typeof j.character_count !== 'number' || typeof j.character_limit !== 'number') return null;
    return {
      used: j.character_count,
      limit: j.character_limit,
      resetsAt: typeof j.next_character_count_reset_unix === 'number'
        ? new Date(j.next_character_count_reset_unix * 1000).toISOString()
        : null,
    };
  } catch {
    return null;
  }
}
