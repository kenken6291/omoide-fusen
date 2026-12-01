/**
 * おもいで付箋ボード — 設定ファイル
 * GASを再デプロイしてURLが変わったら GAS_URL だけ書き換えてください。
 * （アプリの「設定」画面で入力した URL は、このファイルより優先されます）
 */
window.APP_CONFIG = {
  APP_NAME: 'おもいで付箋ボード',
  VERSION: '1.11.0',
  GAS_URL: 'https://script.google.com/macros/s/AKfycbzw5OeeBDuEbNiJPPCTYs6cfewKZdWUt334vDL1PP6_syo34C_PP1wgkiFgd6fS0lM7/exec',
  TTS_VOICE: 'Kore',            // Gemini TTS の声（設定画面で変更可）
  NARRATION_MIN_SEC: 6.5,       // 走馬灯で1枚を映す最短秒数
  FLIGHT_DISTANCE_KM: 30,       // 撮影地がこれ以上離れたら地図フライトを挟む
  UPLOAD_PARALLEL: 3,           // 写真を同時にアップロードする数

  // 既定のGeminiモデル（設定画面で選ばなかった時に使う）
  // 空文字 '' = 自動（汎用の最新モデル）
  GEMINI_MODEL: '',

  // 設定画面の「AIモデル」選択肢（value が API のモデルID）
  // 選んだモデルが使えない（廃止・未公開・名前違い）時は、
  // GAS側で汎用の最新モデルへ自動で切り替わります
  // ※ 写真解析・テーマ提案・ナレーション文章に使います（音声読み上げは別の TTS モデル）
  GEMINI_MODEL_OPTIONS: [
    { value: '',                  label: '自動モード（汎用の最新）' },
    { value: 'gemini-4-hydrogen', label: '4 Hydrogen（日々の暮らしをサポート）' },
    { value: 'gemini-4-neon',     label: '4 Neon（Deeper analysis）' },
    { value: 'gemini-4-carbon',   label: '4 Carbon（Code & complex work）' },
    { value: 'gemini-4-argon',    label: '4 Argon' },
    { value: 'gemini-3.8-flash',  label: '3.8 Flash' },
    { value: 'gemini-3.5-flash',  label: '3.5 Flash' },
  ],
};
