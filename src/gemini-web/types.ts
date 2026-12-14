export interface GeminiWebOptions {
  allowModelFallback?: boolean;
  browserMode?: "auto" | "http" | "dom";
  /** Connected apps to mention before the prompt (DOM transport only). */
  apps?: string[];
  appConsent?: "never" | "once";
  youtube?: string;
  generateImage?: string;
  editImage?: string;
  generateVideo?: string;
  outputPath?: string;
  showThoughts?: boolean;
  aspectRatio?: string;
}

export interface GeminiWebResponse {
  text: string | null;
  thoughts: string | null;
  has_images: boolean;
  image_count: number;
  error?: string;
}
