// The few audio worklet globals that TypeScript's DOM types leave out.
declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;
interface Navigator {
  // Safari only.
  audioSession?: { type: string };
}
