export const GUEST_DEFAULT_MODEL = "nvidia/nemotron-3.5-super";

/**
 * チャット/ストリーミング用ホワイトリスト（Nemotron 3.5 系）
 * Transcribe / Content Safety は別エンドポイント・別ルートで扱うため除外
 */
export const NEMOTRON_35_CHAT_MODELS = Object.freeze({
  "nvidia/nemotron-3.5-super": {
    id: "nvidia/nemotron-3.5-super",
    label: "Nemotron 3.5 Super",
    tier: "standard",
    vision: false,
    guestAllowed: true,
  },
  "nvidia/nemotron-3.5-super-vl": {
    id: "nvidia/nemotron-3.5-super-vl",
    label: "Nemotron 3.5 Super VL",
    tier: "vision",
    vision: true,
    guestAllowed: false,
  },
  "nvidia/nemotron-3.5-lightning": {
    id: "nvidia/nemotron-3.5-lightning",
    label: "Nemotron 3.5 Lightning",
    tier: "fast",
    vision: false,
    guestAllowed: false,
  },
  "nvidia/nemotron-3.5-decision": {
    id: "nvidia/nemotron-3.5-decision",
    label: "Nemotron 3.5 Decision",
    tier: "reasoning",
    vision: false,
    guestAllowed: false,
  },
  "nvidia/nemotron-3.5-bolt": {
    id: "nvidia/nemotron-3.5-bolt",
    label: "Nemotron 3.5 Bolt",
    tier: "compact",
    vision: false,
    guestAllowed: false,
  },
});

/**
 * 補助系モデル定義（チャットルーターのホワイトリストとは分離）
 */
export const NEMOTRON_35_AUX_MODELS = Object.freeze({
  transcribe: "nvidia/nemotron-3.5-transcribe",
  contentSafety: "nvidia/nemotron-3.5-content-safety",
});

/**
 * 認証状態に応じて最終モデルを決定（未ログイン時はサーバー側で強制上書き）
 */
export function resolveAllowedModel({ requestedModel, authenticated, env }) {
  const guestFixed =
    typeof env?.GUEST_FIXED_MODEL === "string" &&
    env.GUEST_FIXED_MODEL in NEMOTRON_35_CHAT_MODELS
      ? env.GUEST_FIXED_MODEL
      : GUEST_DEFAULT_MODEL;

  if (!authenticated) {
    return {
      model: guestFixed,
      enforcedGuestLock: true,
      meta: NEMOTRON_35_CHAT_MODELS[guestFixed],
    };
  }

  if (
    typeof requestedModel === "string" &&
    requestedModel in NEMOTRON_35_CHAT_MODELS
  ) {
    return {
      model: requestedModel,
      enforcedGuestLock: false,
      meta: NEMOTRON_35_CHAT_MODELS[requestedModel],
    };
  }

  return {
    model: guestFixed,
    enforcedGuestLock: false,
    meta: NEMOTRON_35_CHAT_MODELS[guestFixed],
  };
}

export function listAvailableModels({ authenticated }) {
  return Object.values(NEMOTRON_35_CHAT_MODELS).map((m) => ({
    id: m.id,
    label: m.label,
    tier: m.tier,
    vision: m.vision,
    selectable: authenticated ? true : m.guestAllowed,
  }));
}
