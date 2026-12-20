import { ToolRegistry } from '@homelab/tool-sdk';
import { echoTool } from '@homelab/tool-echo';
import { weatherTool } from '@homelab/tool-weather';
import { timeTool } from '@homelab/tool-time';
import { locationTool } from '@homelab/tool-location';
import { loggerTool } from '@homelab/tool-logger';
import { httpRequestTool } from '@homelab/tool-http-request';
import { webSearchTool } from '@homelab/tool-web-search';
import { aiSummarizeTool } from '@homelab/tool-ai-summarize';
import { webhookTriggerTool } from '@homelab/tool-trigger-webhook';
import { emailMailerooTool, emailSmtpTool } from '@homelab/tool-email-send';
import { pdfTool, screenshotTool } from '@homelab/tool-browser-capture';
import { chatNodes } from '@homelab/tool-ai-gateway';
import { localSpeechToTextTool, speechToTextTool } from '@homelab/tool-audio';
import { ttsGeminiTool, ttsKokoroTool, ttsPiperTool } from '@homelab/tool-tts';
import { ideasNextTool, ideasPackageTool, ideasResearchTool, lofiPlanTool, remakePostTool, storyBibleTool, musicInspireTool, musicPickTool, audiobookWriteTool, musicTrendingTool, storyboardTool, rssReadTool, trendsResearchTool, urlMetadataTool, webReaderTool } from '@homelab/tool-research';
import {
  youtubeAnalyticsTool,
  youtubeDeleteTool,
  youtubePublishTool,
  youtubeResearchTool,
  youtubeStatsTool,
} from '@homelab/tool-youtube';
import {
  facebookDeleteTool,
  facebookPostTool,
  facebookPublishTool,
  facebookStatsTool,
  instagramPublishTool,
  instagramStatsTool,
} from '@homelab/tool-meta';
import { tiktokPublishTool, tiktokStatsTool } from '@homelab/tool-tiktok';
import { ffmpegTool, mediaAnalyzeTool, mediaChaptersTool, thumbnailTool } from '@homelab/tool-media';
import {
  cutoutVectorTool,
  generateImageTool,
  ocrTool,
  removeBackgroundTool,
  vectorizeTool,
} from '@homelab/tool-imaging';
import { stockNodes } from '@homelab/tool-stock';
import { approvalTool } from '@homelab/tool-approval';
import { ideaTool } from '@homelab/tool-idea';
import {
  insightsApplyGrowthPlanTool,
  insightsContentPolicyReviewTool,
  insightsDraftCommentReplyTool,
  insightsDescribeVideoTool,
  insightsDiagnoseChannelTool,
  insightsGrowthStrategistTool,
  insightsLearnTool,
  insightsOptimiseChannelTool,
  insightsRateVideoTool,
  insightsReviewPortfolioTool,
} from '@homelab/tool-insights';
import { ideasReelInspireTool, mediaImportUrlTool } from '@homelab/tool-reels';
import { collectTool as seriesCollectTool, songsCollectTool } from '@homelab/tool-series';
import {
  characterTool,
  flowImageToVideoTool,
  flowIngredientsToVideoTool,
  storyRenderTool,
  flowTextToVideoTool,
  gatewayHealthTool,
  facebookSuiteDeleteTool,
  facebookSuiteProfileTool,
  facebookSuiteStatsTool,
  facebookSuiteUploadTool,
  youtubeStudioChannelTool,
  youtubeStudioCommentsTool,
  youtubeStudioDeleteTool,
  youtubeStudioEditTool,
  youtubeStudioStatsTool,
  youtubeStudioTestTool,
  youtubeStudioUploadTool,
  geminiImageToVideoTool,
  geminiAnalyzeTool,
  geminiTextToVideoTool,
  imageTool,
  thumbnailDesignTool,
  musicTool,
  qwenImageToVideoTool,
  qwenTextToVideoTool,
  researchTool,
  tiktokAdsShowcaseProductTool,
  tiktokAdsVideoTool,
} from '@homelab/tool-gateway';
import { antigravityChatTool, antigravityQuotaTool } from '@homelab/tool-antigravity';
import { visualHtmlTool } from '@homelab/tool-visual';
import { productNodes } from '@homelab/tool-product';
import { claudeCodeTool, codexTool } from '@homelab/tool-coding-agents';
import { sceneVideoTool } from '@homelab/tool-scene-video';
import { editorRenderTool } from '@homelab/tool-editor-render';
import {
  kaggleAudioTool,
  kaggleImageTool,
  kaggleMusicTool,
  kaggleVideoTool,
} from '@homelab/tool-kaggle-generate';

/**
 * The one place tools are registered.
 *
 * A line here makes a tool visible to the API (listing, input validation,
 * health), executable by the worker, schedulable against the resource budget,
 * and available as a node in the workflow editor — all at the same instant.
 * There is no second list to keep in sync, and no node to implement
 * separately: the node is derived from the manifest
 * (docs/node-generation.md, ADR 0008).
 *
 * Use the `add-tool` skill.
 */
export const toolRegistry = new ToolRegistry().registerAll([
  echoTool,
  weatherTool,
  timeTool,
  locationTool,
  loggerTool,
  httpRequestTool,
  webSearchTool,
  aiSummarizeTool,
  webhookTriggerTool,
  emailSmtpTool,
  emailMailerooTool,
  screenshotTool,
  pdfTool,
  // One chat node per registered AI provider, built from one factory. Spread
  // rather than listed so adding a provider does not also mean editing this
  // file — the tools are still individually registered and individually
  // validated, which is what this list is for.
  ...chatNodes,
  speechToTextTool,
  localSpeechToTextTool,
  ttsGeminiTool,
  ttsKokoroTool,
  ttsPiperTool,
  webReaderTool,
  rssReadTool,
  urlMetadataTool,
  youtubeResearchTool,
  youtubePublishTool,
  youtubeAnalyticsTool,
  youtubeStatsTool,
  youtubeDeleteTool,
  instagramPublishTool,
  instagramStatsTool,
  facebookPublishTool,
  facebookPostTool,
  facebookStatsTool,
  facebookDeleteTool,
  tiktokPublishTool,
  tiktokStatsTool,
  ffmpegTool,
  mediaChaptersTool,
  thumbnailTool,
  removeBackgroundTool,
  vectorizeTool,
  cutoutVectorTool,
  ocrTool,
  generateImageTool,
  // One node per stock library, derived from `STOCK_PROVIDERS`.
  ...stockNodes,
  approvalTool,
  // Four separate generation nodes over one Kaggle executor. Listed
  // individually rather than spread: they are different workloads with
  // different parameters, not variations of one thing.
  kaggleImageTool,
  kaggleVideoTool,
  kaggleAudioTool,
  kaggleMusicTool,
  // Generation through the gateway — a separate server that owns
  // every provider session. Listed individually: they are several different
  // providers behind one credential, and a spread would hide that.
  // The node a content pipeline starts at: one theme in, and every prompt the
  // generators downstream need out. Listed with the gateway nodes because that
  // is what it runs on.
  // The check every content template starts with: does the gateway have the
  // providers this run needs, right now, before a minute of quota is spent.
  gatewayHealthTool,
  facebookSuiteDeleteTool,
  facebookSuiteProfileTool,
  facebookSuiteStatsTool,
  facebookSuiteUploadTool,
  youtubeStudioChannelTool,
  youtubeStudioCommentsTool,
  youtubeStudioDeleteTool,
  youtubeStudioEditTool,
  youtubeStudioStatsTool,
  youtubeStudioTestTool,
  youtubeStudioUploadTool,
  // The cast drawn once and remembered, so every episode's first frame is
  // drawn from the same picture (ADR 0035). Listed before the idea node it feeds.
  characterTool,
  ideaTool,
  insightsLearnTool,
  insightsOptimiseChannelTool,
  insightsReviewPortfolioTool,
  insightsGrowthStrategistTool,
  insightsApplyGrowthPlanTool,
  insightsDiagnoseChannelTool,
  insightsDescribeVideoTool,
  insightsRateVideoTool,
  insightsContentPolicyReviewTool,
  insightsDraftCommentReplyTool,
  // The parts of an arc, gathered from the lab's own history for the
  // compilation branch (ADR 0036) — a decision the graph routes on.
  seriesCollectTool,
  // The daily song's mix: gathered day by day, made at 45 minutes (docs/remake-mix.md).
  songsCollectTool,
  trendsResearchTool,
  // The daily ideas list for the Overview page, written by the worker's sweep.
  ideasResearchTool,
  musicTrendingTool,
  flowTextToVideoTool,
  flowImageToVideoTool,
  flowIngredientsToVideoTool,
  storyRenderTool,
  qwenTextToVideoTool,
  qwenImageToVideoTool,
  geminiTextToVideoTool,
  geminiImageToVideoTool,
  geminiAnalyzeTool,
  tiktokAdsVideoTool,
  tiktokAdsShowcaseProductTool,
  imageTool,
  thumbnailDesignTool,
  musicTool,
  // One chat node per account rather than one node with a provider dropdown:
  // these providers disagree about what a chat is — which of them can be told a
  // model, which keeps a conversation, which returns its reasoning — and a
  // single node would show every control and honour a third of them.
  researchTool,
  // Antigravity is reached in this process rather than through the gateway —
  // plain HTTPS with an OAuth token, so there is no browser session for a
  // separate server to own (docs/adr/0032). Listed individually, like the
  // gateway nodes: they are two different acts behind one credential type.
  antigravityChatTool,
  antigravityQuotaTool,
  // A visual designed for whatever data is in hand — Nova's weather card, a
  // stats chart — rendered in a sandbox wherever a file is previewed.
  visualHtmlTool,
  // The Antigravity studio's scene render, as an ordinary Job. Its FIFO,
  // progress file and restart sweep are all things a Job already is.
  sceneVideoTool,
  editorRenderTool,
  mediaAnalyzeTool,
  storyboardTool,
  ideasNextTool,
  ideasPackageTool,
  // A lofi mix, planned as one document before any music is made (docs/lofi.md).
  lofiPlanTool,
  // A remake mix's post — the songs themselves are music.inspire's (docs/remake-mix.md).
  remakePostTool,
  // A ten-minute story, written and checked before it is rendered (docs/long-story.md).
  storyBibleTool,
  musicInspireTool,
  // Today's chart song for the daily song, never the same one twice in 60 days.
  musicPickTool,
  // The nightly audiobook: a complete story, chapter by chapter, for a narrator (docs/audiobook.md).
  audiobookWriteTool,
  // The digital-product line (docs/tools/product.md): problem → outline →
  // workbook/template/app → layout → quality → improve → package → promo.
  // Spread in the order a product is made, which is the palette's order too.
  ...productNodes,
  // Coding agents on the operator's own subscriptions, each in a sandbox
  // (docs/coding-agents.md). Two tools, two pools: a Claude run never waits
  // on a Codex account.
  claudeCodeTool,
  codexTool,
  // Reel inspiration (docs/ideas-studio.md addendum): download, learn its
  // structure, never its words or footage.
  mediaImportUrlTool,
  ideasReelInspireTool,
]);

export { ToolRegistry };
