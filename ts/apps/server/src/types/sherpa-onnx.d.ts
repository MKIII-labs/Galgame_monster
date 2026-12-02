/**
 * sherpa-onnx（WASM 版）的最小类型声明。
 *
 * 上游只发布 JS，没有 .d.ts；这里只声明语音识别用到的部分。
 */
declare module "sherpa-onnx" {
  export interface SttStream {
    acceptWaveform(sampleRate: number, samples: Float32Array): void;
    inputFinished(): void;
    free(): void;
  }

  export interface SttResult {
    text?: string;
  }

  export interface OfflineRecognizer {
    createStream(): SttStream;
    decode(stream: SttStream): void;
    getResult(stream: SttStream): SttResult;
  }

  export interface OnlineRecognizer {
    createStream(): SttStream;
    isReady(stream: SttStream): boolean;
    decode(stream: SttStream): void;
    getResult(stream: SttStream): SttResult;
  }

  export interface DenoisedAudio {
    samples: Float32Array;
    sampleRate: number;
  }

  export interface OnlineSpeechDenoiser {
    sampleRate: number;
    run(samples: Float32Array, sampleRate: number): DenoisedAudio;
    flush(): DenoisedAudio;
  }

  const sherpa: {
    version: string;
    createOfflineRecognizer(config: Record<string, unknown>): OfflineRecognizer;
    createOnlineRecognizer(config: Record<string, unknown>): OnlineRecognizer;
    createOnlineSpeechDenoiser(config: Record<string, unknown>): OnlineSpeechDenoiser;
  };

  export default sherpa;
}
