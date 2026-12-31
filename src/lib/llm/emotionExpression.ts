/**
 * ARKit blendshape presets for LLM emotion tags. Values are intentionally
 * moderate so they can be layered underneath the manual Smile/Talk overlays
 * and the TTS mouth-shape animation.
 */
import type { LlmEmotionTag } from './emotionTags';

export type EmotionArkitWeights = Record<string, number>;

export const EMOTION_ARKIT_WEIGHTS: Record<LlmEmotionTag, Readonly<EmotionArkitWeights>> = {
  neutral: {},
  happy: {
    mouthSmileLeft: 0.72,
    mouthSmileRight: 0.72,
    cheekSquintLeft: 0.42,
    cheekSquintRight: 0.42,
    eyeSquintLeft: 0.22,
    eyeSquintRight: 0.22,
    mouthDimpleLeft: 0.22,
    mouthDimpleRight: 0.22,
    mouthUpperUpLeft: 0.1,
    mouthUpperUpRight: 0.1,
  },
  sad: {
    browInnerUp: 0.52,
    browDownLeft: 0.14,
    browDownRight: 0.14,
    mouthFrownLeft: 0.5,
    mouthFrownRight: 0.5,
    eyeSquintLeft: 0.14,
    eyeSquintRight: 0.14,
    mouthLowerDownLeft: 0.12,
    mouthLowerDownRight: 0.12,
  },
  angry: {
    browDownLeft: 1.0,
    browDownRight: 1.0,
    eyeSquintLeft: 0.42,
    eyeSquintRight: 0.42,
    eyeBlinkLeft: 0.14,
    eyeBlinkRight: 0.14,
    cheekSquintLeft: 0.3,
    cheekSquintRight: 0.3,
    noseSneerLeft: 0.78,
    noseSneerRight: 0.78,
    mouthPressLeft: 1.0,
    mouthPressRight: 1.0,
    mouthFrownLeft: 1.0,
    mouthFrownRight: 1.0,
    mouthStretchLeft: 0.55,
    mouthStretchRight: 0.55,
    mouthRollUpper: 0.35,
    mouthRollLower: 0.35,
  },
  surprised: {
    browInnerUp: 0.45,
    browOuterUpLeft: 0.62,
    browOuterUpRight: 0.62,
    eyeWideLeft: 0.58,
    eyeWideRight: 0.58,
    mouthFunnel: 0.2,
    jawOpen: 0.12,
  },
  curious: {
    browOuterUpLeft: 0.38,
    browOuterUpRight: 0.16,
    browInnerUp: 0.2,
    browDownRight: 0.12,
    eyeWideLeft: 0.2,
    eyeWideRight: 0.26,
    mouthPucker: 0.1,
  },
  warm: {
    mouthSmileLeft: 0.44,
    mouthSmileRight: 0.44,
    cheekSquintLeft: 0.24,
    cheekSquintRight: 0.24,
    eyeSquintLeft: 0.28,
    eyeSquintRight: 0.28,
    mouthDimpleLeft: 0.12,
    mouthDimpleRight: 0.12,
    browInnerUp: 0.08,
  },
};

export function emotionArkitWeights(emotion: LlmEmotionTag): EmotionArkitWeights {
  return { ...EMOTION_ARKIT_WEIGHTS[emotion] };
}
