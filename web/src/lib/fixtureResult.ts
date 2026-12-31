export type FixtureResult = {
  // Paths relative to dist, with the original file bytes encoded as base64.
  files: Record<string, string>;
  previewHtml: string;
};

export type FixtureResultLoader = () => Promise<FixtureResult>;
