import type { BaseSettings } from "./shared.ts";

export interface KindleSettings extends BaseSettings {
  driveParentFolderName: string;
  bookFolderPrefix: string;
  processedFolderName: string;
  obsidianKindleFolder: string;
  kindleClaudeModelId: string;
}

export interface ProcessKindleResult {
  foldersScanned: number;
  imagesSummarized: number;
  imagesFailed: number;
  deferred?: number;
  errors?: string[];
  links?: Array<{ folderName: string; documentId: string }>;
  folderLookup?: string;
}

export interface KindleHighlightItem {
  id: string;
  title: string;
  noteKey: string;
  text: string;
}

export interface KindleHighlightsLocalSettings extends BaseSettings {
  kindleFolderName: string;
  maxHighlightsPerRun: number;
  stateFileName: string;
}

export interface KindleHighlightsState {
  notifiedIds: string[];
  updatedAt: string;
  cycleCount: number;
}

export interface RunKindleHighlightsLocalResult {
  sent: boolean;
  selectedCount: number;
  totalHighlights: number;
  cycleReset: boolean;
  cycleCount: number;
  items: KindleHighlightItem[];
  message: string | null;
}
