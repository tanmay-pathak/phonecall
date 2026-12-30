// List prices in millionths of a US dollar, used only for what a provider doesn't report per call. Checked on 2026-12-30.
export const PRICES = {
  // https://www.twilio.com/en-us/voice/pricing/us. Twilio rounds each part of a minute up to a whole one:
  // https://support.twilio.com/hc/en-us/articles/223132307-How-Are-Twilio-Voice-Call-Duration-Minutes-Calculated-for-Billing
  streamMinute: 4_400,
  // https://docs.grok.com/developers/pricing. The docs don't say whether silence is billed, how time is rounded, or what counts as a text input.
  voiceMinute: 80_000,
  textInput: 4_000,
};
// Left out: xAI's $0.01 a minute for telephony. https://x.ai/api/voice doesn't say whether it covers a customer's own number,
// and https://docs.grok.com/developers/model-capabilities/audio/speech-to-speech/sip, which this app follows, mentions no fee.

// https://docs.grok.com/developers/cost-tracking: 1 USD is 10,000,000,000 ticks.
export const TICKS_PER_MICRO = 10_000;
