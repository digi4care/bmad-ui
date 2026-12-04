// Re-export domain module APIs for consumers (vite-plugin-static-data.ts, vite.config.ts)
export {
	analyticsToRuntimeSession,
	buildAnalyticsPayload,
	readAnalyticsStore,
	upsertAnalyticsSession,
} from "./server/analytics/index.ts";
export { artifactsRoot } from "./server/paths.ts";
export {
	attachApi,
	buildDocDetailPayload,
	buildDocsListPayload,
	buildOverviewPayload,
	buildWorkflowStepDetailPayload,
} from "./server/routes/index.ts";
export {
	buildSessionDetailPayload,
	fallbackSummary,
	getCompletedSessionSummary,
} from "./server/logs/index.ts";
export {
	deriveStoryStepStateFromStatus,
	loadSprintOverview,
	STORY_WORKFLOW_STEPS,
} from "./server/sprint/index.ts";
export {
	epicsFile,
	findStoryMarkdown,
	getEpicMetadataFromMarkdown,
	getPlannedStoriesFromEpics,
	getStoryContentFromEpics,
} from "./server/epics/index.ts";
export {
	loadOrCreateRuntimeState,
	markZombieAnalyticsSessionsFailed,
	markZombieSessionsAsFailed,
	readRuntimeStateFile,
	setBuildMode,
} from "./server/runtime/index.ts";
export {
	linksFile,
	parseSimpleYamlList,
} from "./server/links-notes/links.ts";
