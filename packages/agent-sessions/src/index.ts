// Entire.io checkpoint reader
export {
  hasEntireBranch,
  listCheckpoints,
  loadCheckpoint,
  loadAllCheckpoints,
} from "./entire-reader.js";

// Claude Code native transcripts
export {
  getClaudeProjectDir,
  hasNativeTranscripts,
  listNativeSessions,
  loadNativeSession,
  listAllNativeProjects,
  listNativeSessionsBySlug,
  loadNativeSessionBySlug,
} from "./claude.js";
export type {
  ClaudeSessionReaderOptions,
} from "./claude.js";

// OpenAI Codex CLI native sessions
export {
  hasCodexSessions,
  listCodexProjects,
  listCodexSessionsForProject,
  loadCodexSession,
  loadCodexSessionCheckpoint,
  codexSessionToCheckpoint,
} from "./codex.js";
export type {
  CodexProject,
  CodexSessionFile,
  CodexSessionReaderOptions,
  CodexTranscriptEntry,
} from "./codex.js";

// Sourcegraph Amp native sessions
export {
  hasAmpSessions,
  listAmpProjects,
  listAmpSessionsForProject,
  getAmpThreadProjectPath,
  listAmpThreadFiles,
} from "./amp.js";
export type { AmpFileChange, AmpSessionReaderOptions, AmpThread } from "./amp.js";

// Gemini CLI native sessions
export {
  hasGeminiSessions,
  listGeminiProjects,
  listGeminiSessionsForProject,
  loadGeminiSession,
} from "./gemini.js";
export type {
  GeminiProject,
  GeminiSessionFile,
  GeminiSessionReaderOptions,
  GeminiTranscriptEntry,
} from "./gemini.js";

// Transcript normalization
export { parseTranscript } from "./transcript.js";

// Provenance: who wrote each piece of text (the person, the agent, a tool, a web page, pasted text, automation)
export {
  addressesAI,
  classifyClaudeUserRecord,
  classifyCodexUserText,
  classifyUserText,
  claudeRecordText,
  COMPACTION_MARKER,
  COORDINATOR_PREFIX,
  entryOrigin,
  entrySpans,
  isTrusted,
  LOCAL_COMMANDS,
  looksLikeOwnWords,
  ownText,
  splitUserText,
  toolInputText,
  toolResultProvenance,
  untrustedText,
} from "./provenance.js";
export type { MessageProvenance, Origin, SpanKind, TextSpan } from "./provenance.js";

// Shared types
export type {
  AgentType,
  Checkpoint,
  CheckpointInfo,
  CheckpointRoot,
  CheckpointSummary,
  CodeLearning,
  EntryType,
  InitialAttribution,
  NativeProject,
  Session,
  SessionEntry,
  SessionMetadata,
  SessionMetrics,
  TokenUsage,
} from "./types.js";
