'use client';

import { useSyncExternalStore } from 'react';
import { useHydrated } from '@/hooks/use-hydrated';
import { useChatStore } from '@/lib/store/chat-store';
import { useKeysStore } from '@/lib/store/keys-store';
import { isRecordingSupported } from '@/lib/voice/elevenlabs';
import { isRecognitionSupported } from '@/lib/voice/recognition';

export { VoiceOverlay } from './voice-overlay';

const noopSubscribe = () => () => {};

/**
 * Whether hands-free voice mode can run here (contract: docs/ARCHITECTURE.md).
 * The composer's + menu opens it; `ready` is false until the stores hydrate.
 */
export function useVoiceModeSupport(): { supported: boolean; ready: boolean } {
  const hydrated = useHydrated();
  // Server render assumes support; the client corrects it after hydration.
  const browserVoice = useSyncExternalStore(noopSubscribe, isRecognitionSupported, () => true);
  const canRecord = useSyncExternalStore(noopSubscribe, isRecordingSupported, () => true);
  const wantsEleven = useChatStore((s) => s.settings.voiceEngine === 'elevenlabs');
  const hasElevenKey = useKeysStore((s) => !!s.keys.elevenlabs);
  // ElevenLabs records with MediaRecorder, so it also works where Web Speech is missing (Firefox).
  return { supported: browserVoice || (wantsEleven && hasElevenKey && canRecord), ready: hydrated };
}
