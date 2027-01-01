export interface WasmVerifySummary {
  valid: boolean;
  byte_length: number;
  export_count: number;
  sample_ball_x: number;
  sample_paddle_x: number;
}

export function compileJsToWasmSummary(jsSource: string): Promise<WasmVerifySummary>;
export function runWasmStepX(jsSource: string, x: number, vx: number): Promise<number>;
