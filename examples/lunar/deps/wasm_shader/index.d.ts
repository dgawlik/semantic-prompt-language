export interface LunarWasmSummary {
  valid: boolean;
  byte_length: number;
  export_count: number;
  center_rgba: number;
  sky_rgba: number;
  frame_pixels: number;
}

export function compileShaderJsToWasmSummary(jsSource: string): Promise<LunarWasmSummary>;
