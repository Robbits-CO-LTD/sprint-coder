import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { z } from 'zod';
import {
  graphRenderInputSchema,
  graphGetInputSchema,
  graphCancelInputSchema,
  graphHistoryInputSchema,
  graphHistorySchema,
  graphCompareInputSchema,
  graphDiffSchema,
  graphGenerationSchema,
  graphSourceRefSchema,
  graphSourcesInputSchema,
  graphSourcePreviewInputSchema,
  graphSourcePreviewSchema,
  graphSourceCheckInputSchema,
  graphSourceStatusSchema,
  graphMissionReviewSchema,
  graphMissionStartInputSchema,
  graphMissionResumeInputSchema,
  graphWorkspaceReviewSchema,
  graphMissionUpdateInputSchema,
  graphMissionUpdateReviewSchema,
  graphMissionUpdateAgreementSchema,
  graphReleaseInputSchema,
  graphViewSchema,
  IPC_CHANNELS,
  anthropicConnectionCreateInputSchema,
  appInfoSchema,
  approvalResolveInputSchema,
  approvalSummarySchema,
  canvasViewSchema,
  canvasViewSaveInputSchema,
  canvasViewSaveResultSchema,
  chatMessageSchema,
  commandSummarySchema,
  commandOutputPageInputSchema,
  commandOutputPageSchema,
  commandOutputTailInputSchema,
  commandEnvelopeSchema,
  commandResultSchema,
  emptyPayloadSchema,
  permissionSetInputSchema,
  permissionSettingsSchema,
  modelCatalogQueryInputSchema,
  modelCatalogQueryResultSchema,
  modelCatalogSelectionSetInputSchema,
  modelSelectionSchema,
  openAIConnectionCreateInputSchema,
  openRouterConnectionCreateInputSchema,
  orcaRouterConnectionCreateInputSchema,
  providerConnectionSchema,
  providerConnectionViewSchema,
  providerConnectionModelReleaseUpdateInputSchema,
  providerConnectionRateLimitLowerInputSchema,
  providerProfileConnectionCreateInputSchema,
  providerProfileConnectionCreateResultSchema,
  providerProfileSchema,
  projectAssignTaskInputSchema,
  projectContextManifestGetInputSchema,
  projectContextManifestSchema,
  projectContextManifestsListInputSchema,
  projectContextManifestSummarySchema,
  projectCreateInputSchema,
  projectFolderPickerResultSchema,
  projectFolderSchema,
  projectFoldersListInputSchema,
  projectFoldersReplaceInputSchema,
  projectGetInputSchema,
  projectInstructionResultSchema,
  projectInstructionSetInputSchema,
  projectMemoriesListInputSchema,
  projectMemoryCreateInputSchema,
  projectMemorySchema,
  projectMemoryUpdateInputSchema,
  projectReferenceAddInputSchema,
  projectReferencePickInputSchema,
  projectReferenceRemoveInputSchema,
  projectReferenceSchema,
  projectReferencesListInputSchema,
  projectReferenceUpdateInputSchema,
  projectSummarySchema,
  projectUnassignTaskInputSchema,
  projectUpdateInputSchema,
  connectionIdSchema,
  createdSkillMutationInputSchema,
  createdSkillEnabledInputSchema,
  runtimeModelSetInputSchema,
  runtimeEffortSetInputSchema,
  runtimeCodexEffortSetInputSchema,
  runtimeSetInputSchema,
  runtimeSettingsGetInputSchema,
  runtimeSettingsSchema,
  sprintCoderPrePromptSchema,
  sprintCoderPrePromptSetInputSchema,
  assistantPreferencesStateSchema,
  assistantPreferencesSetInputSchema,
  assistantPreferencesSetResultSchema,
  settingsProposalClearedSchema,
  settingsProposalDecisionSchema,
  settingsProposalDismissSchema,
  settingsProposalViewSchema,
  skillActivationPolicyInputSchema,
  skillCatalogSchema,
  skillCatalogRequestSchema,
  skillCatalogItemSchema,
  skillExportInputSchema,
  contextInputEventSchema,
  reasoningBatchSchema,
  runtimeStatusSchema,
  updateCheckResultSchema,
  updateInstallStateSchema,
  updateHealthSchema,
  desktopControlActivitySchema,
  desktopControlPermissionPaneSchema,
  desktopControlPermissionsSchema,
  runtimeFailureDiagnosticQuerySchema,
  runtimeFailureDiagnosticExportSchema,
  fileChangeRecordSchema,
  filePathPayloadSchema,
  fileOpenResultSchema,
  fileSaveInputSchema,
  fileSaveResultSchema,
  geminiConnectionCreateInputSchema,
  fileEditFrameSchema,
  generatedImageSchema,
  generatedImageBytesSchema,
  generatedImageRefSchema,
  goalControlInputSchema,
  goalResumeInputSchema,
  goalRunResultSchema,
  goalStartInputSchema,
  imageAttachmentCapabilitySchema,
  imageAttachmentDropInputSchema,
  imageAttachmentDropResultSchema,
  imageAttachmentMetadataListSchema,
  imageAttachmentMetadataSchema,
  imageAttachmentPreviewInputSchema,
  imageAttachmentPreviewSchema,
  imageAttachmentRemoveInputSchema,
  taskArchivedInputSchema,
  taskCreateInputSchema,
  taskDraftInputSchema,
  providerConnectionWebSearchEndpointUpdateInputSchema,
  webSearchEligibilityInputSchema,
  webSearchStartSchema,
  webSearchCancelSchema,
  webSearchEligibilitySchema,
  webSearchResultSchema,
  webSearchHistoryRowsSchema,
  modelSupplementStartSchema,
  modelSupplementCancelSchema,
  modelSupplementResultSchema,
  modelSupplementRowsSchema,
  unstartedTaskSchema,
  taskGoalInputSchema,
  taskIdPayloadSchema,
  taskPinnedInputSchema,
  taskRenameInputSchema,
  taskSummarySchema,
  sideChatSendSchema,
  sideChatViewSchema,
  taskRunningWorkSchema,
  taskSkillSelectionInputSchema,
  teamDetailSchema,
  teamEventSchema,
  teamSubscriptionInputSchema,
  teamSubscriptionSnapshotSchema,
  teamHireWorkerInputSchema,
  teamMissionSummarySchema,
  teamResumeMissionInputSchema,
  teamContinuePastLimitInputSchema,
  teamEndAtLimitInputSchema,
  teamSwitchLimitRuleInputSchema,
  teamResumeExecutionInputSchema,
  teamResumeExecutionIntegrationInputSchema,
  teamRetainedWorktreeInspectionSchema,
  teamRetainedWorktreeListSchema,
  teamRetainedWorktreeListInputSchema,
  teamRetainedWorktreeRefSchema,
  teamMessageSummarySchema,
  teamPolicyUpdateInputSchema,
  teamPolicySchema,
  teamModelResearchSettingsSchema,
  teamModelResearchSettingsSetInputSchema,
  teamConcurrencySettingsSchema,
  teamConcurrencySettingsSetInputSchema,
  teamModelSelectionGuidanceSchema,
  teamModelSelectionGuidanceSetInputSchema,
  teamAutoContinueControlInputSchema,
  teamAutoContinueSettingSchema,
  teamAutoContinueStateSchema,
  teamUsageModeStateSchema,
  teamModelRestrictionSetInputSchema,
  teamModelSettingsSchema,
  teamSendMessageInputSchema,
  teamSummarySchema,
  teamWorkerRefSchema,
  workerSummarySchema,
  turnCancelInputSchema,
  turnEventSchema,
  xAIConnectionCreateInputSchema,
  turnQueueInputSchema,
  turnQueueResultSchema,
  persistentHistoryEntrySchema,
  turnModelComparisonSchema,
  turnSnapshotSchema,
  contextPreviewInputSchema,
  contextPreviewResultSchema,
  turnStartInputSchema,
  turnStartResultSchema,
  turnSkillSelectionsSchema,
  turnSteerInputSchema,
  turnStopAndSendInputSchema,
  turnSubscriptionInputSchema,
  workspaceSelectionSchema,
  effectiveWorkspaceSetSchema,
  type CommandEnvelope,
  type CommandResult,
  type SprintCoderApi,
} from '@sprint-coder/contracts';
import { createTeamSubscriptionBuffer } from './team-subscription-buffer';
import { createImageDropCapture } from './image-drop';
import { isZoomPercent } from '../window-zoom';
import { WINDOW_CONTROL_CHANNELS } from '../window-controls';
import {
  applyThemeBeforeFirstPaint,
  DEFAULT_THEME,
  isThemeId,
  themeOrDefault,
  WINDOW_THEME_CHANNELS,
  type ThemeId,
} from '../window-theme';
import { clipboardCarriesImage, createTrustedImagePasteGate } from '../clipboard-image-paste';

async function invoke<TInput, TOutput>(
  channel: string,
  inputSchema: z.ZodType<TInput>,
  outputSchema: z.ZodType<TOutput>,
  payload: TInput,
): Promise<TOutput> {
  return invokeEnvelope(
    channel,
    inputSchema,
    outputSchema,
    payload,
    crypto.randomUUID(),
    crypto.randomUUID(),
  );
}

async function invokeEnvelope<TInput, TOutput>(
  channel: string,
  inputSchema: z.ZodType<TInput>,
  outputSchema: z.ZodType<TOutput>,
  payload: TInput,
  requestId: string,
  operationId: string,
): Promise<TOutput> {
  const parsedPayload = inputSchema.parse(payload);
  const scopedTaskId = getTaskId(parsedPayload);
  const envelope: CommandEnvelope<TInput> =
    scopedTaskId === undefined
      ? { requestId, operationId, payload: parsedPayload }
      : { requestId, operationId, taskId: scopedTaskId, payload: parsedPayload };
  const validatedEnvelope = commandEnvelopeSchema(inputSchema).parse(envelope);
  const rawResult: unknown = await ipcRenderer.invoke(channel, validatedEnvelope);
  if (channel === IPC_CHANNELS.providersCreateProfileConnection) {
    const providerResult = providerProfileConnectionCreateResultSchema.parse(rawResult);
    if (providerResult.requestId !== requestId) throw new Error('IPC response correlation failed');
    if (!providerResult.ok) throw new Error(providerResult.error.userMessage);
  }
  const result = commandResultSchema(outputSchema).parse(rawResult) as CommandResult<TOutput>;
  if (result.requestId !== requestId) throw new Error('IPC response correlation failed');
  if (!result.ok) {
    // Electron copies Error.message across contextBridge but drops custom fields such as code.
    if (channel.startsWith('sprint-coder:skills:')) return Promise.reject(result.error);
    const error = new Error(result.error.userMessage);
    (error as Error & { code?: string }).code = result.error.code;
    throw error;
  }
  return result.value;
}

function getTaskId(value: unknown): string | undefined {
  return typeof value === 'object' &&
    value !== null &&
    'taskId' in value &&
    typeof value.taskId === 'string'
    ? value.taskId
    : undefined;
}

const trustedImagePaste = createTrustedImagePasteGate(() => Date.now());
// Capture phase: this runs before any listener the page installed, and `isTrusted` is false for
// every event the page can dispatch itself.
window.addEventListener(
  'paste',
  (event) => {
    if (event.isTrusted && clipboardCarriesImage(event.clipboardData)) trustedImagePaste.arm();
  },
  true,
);

const imageDropCapture =
  typeof document === 'undefined'
    ? undefined
    : createImageDropCapture(document, {
        pathForFile: (file) => webUtils.getPathForFile(file),
        newOperationId: () => crypto.randomUUID(),
        importDrop: (input, operationId) =>
          invokeEnvelope(
            IPC_CHANNELS.attachmentsDrop,
            imageAttachmentDropInputSchema,
            imageAttachmentDropResultSchema,
            input,
            crypto.randomUUID(),
            operationId,
          ),
      });

if (imageDropCapture !== undefined) {
  // Bubble after both the window capture guard and the Composer's local file-drop handler.
  for (const type of ['dragenter', 'dragover', 'dragleave', 'dragend', 'drop'] as const)
    document.addEventListener(type, imageDropCapture[type]);
  window.addEventListener('blur', imageDropCapture.blur);
  ipcRenderer.on(IPC_CHANNELS.desktopControlActivityEvent, (_event, raw) => {
    const activity = desktopControlActivitySchema.safeParse(raw);
    if (activity.success) imageDropCapture.updateActivity(activity.data);
  });
}

const api: SprintCoderApi = {
  graphs: {
    requestUpdate: (input) =>
      invoke(
        IPC_CHANNELS.graphsRequestUpdate,
        graphMissionUpdateInputSchema,
        graphMissionUpdateReviewSchema,
        input,
      ),
    reviewUpdate: (input) =>
      invoke(
        IPC_CHANNELS.graphsReviewUpdate,
        graphMissionUpdateInputSchema,
        graphMissionUpdateReviewSchema,
        input,
      ),
    agreeUpdate: (input) =>
      invoke(
        IPC_CHANNELS.graphsAgreeUpdate,
        graphMissionUpdateAgreementSchema,
        teamMissionSummarySchema,
        input,
      ),
    reviewWorkspace: (input) =>
      invoke(
        IPC_CHANNELS.graphsWorkspaceReview,
        graphMissionResumeInputSchema,
        graphWorkspaceReviewSchema,
        input,
      ),
    resumeStep: (input) =>
      invoke(
        IPC_CHANNELS.graphsMissionResumeStep,
        graphMissionResumeInputSchema,
        teamMissionSummarySchema,
        input,
      ),
    resumeIntegration: (input) =>
      invoke(
        IPC_CHANNELS.graphsMissionResumeIntegration,
        graphMissionResumeInputSchema,
        teamMissionSummarySchema,
        input,
      ),
    startMission: (input) =>
      invoke(
        IPC_CHANNELS.graphsMissionStart,
        graphMissionStartInputSchema,
        teamMissionSummarySchema,
        input,
      ),
    reviewMission: (input) =>
      invoke(
        IPC_CHANNELS.graphsMissionReview,
        graphSourceCheckInputSchema,
        graphMissionReviewSchema,
        input,
      ),
    checkSources: (input) =>
      invoke(
        IPC_CHANNELS.graphsSourceCheck,
        graphSourceCheckInputSchema,
        graphSourceStatusSchema,
        input,
      ),
    subscribeSources: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
        const parsed = graphSourceStatusSchema.safeParse(value);
        if (parsed.success) listener(parsed.data);
      };
      ipcRenderer.on(IPC_CHANNELS.graphsSourceStatus, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.graphsSourceStatus, handler);
    },
    sources: (input) =>
      invoke(
        IPC_CHANNELS.graphsSources,
        graphSourcesInputSchema,
        z.array(graphSourceRefSchema).max(64),
        input,
      ),
    previewSource: (input) =>
      invoke(
        IPC_CHANNELS.graphsSourcePreview,
        graphSourcePreviewInputSchema,
        graphSourcePreviewSchema,
        input,
      ),
    render: (input) =>
      invoke(IPC_CHANNELS.graphsRender, graphRenderInputSchema, graphViewSchema, input),
    get: (taskId) =>
      invoke(IPC_CHANNELS.graphsGet, graphGetInputSchema, graphViewSchema.nullable(), { taskId }),
    generation: (taskId) =>
      invoke(IPC_CHANNELS.graphsGeneration, graphGetInputSchema, graphGenerationSchema.nullable(), {
        taskId,
      }),
    subscribeGeneration: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
        const parsed = graphGenerationSchema.safeParse(value);
        if (parsed.success) listener(parsed.data);
      };
      ipcRenderer.on(IPC_CHANNELS.graphsGenerationUpdated, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.graphsGenerationUpdated, handler);
    },
    history: (input) =>
      invoke(IPC_CHANNELS.graphsHistory, graphHistoryInputSchema, graphHistorySchema, input),
    compare: (input) =>
      invoke(IPC_CHANNELS.graphsCompare, graphCompareInputSchema, graphDiffSchema, input),
    cancel: (taskId, generationId) =>
      invoke(IPC_CHANNELS.graphsCancel, graphCancelInputSchema, z.undefined(), {
        taskId,
        generationId,
      }),
    release: (taskId, instanceId) =>
      invoke(IPC_CHANNELS.graphsRelease, graphReleaseInputSchema, z.undefined(), {
        taskId,
        instanceId,
      }),
    subscribe: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
        const parsed = graphViewSchema.safeParse(value);
        if (parsed.success) listener(parsed.data);
      };
      ipcRenderer.on(IPC_CHANNELS.graphsUpdated, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.graphsUpdated, handler);
    },
  },
  app: { getInfo: () => invoke(IPC_CHANNELS.appGetInfo, emptyPayloadSchema, appInfoSchema, {}) },
  zoom: {
    setPercent: (percent) => {
      if (isZoomPercent(percent)) ipcRenderer.send(WINDOW_CONTROL_CHANNELS.setZoom, percent);
    },
    onShortcut: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
        if (value === 'in' || value === 'out' || value === 'reset') listener(value);
      };
      ipcRenderer.on(WINDOW_CONTROL_CHANNELS.zoomShortcut, handler);
      return () => ipcRenderer.removeListener(WINDOW_CONTROL_CHANNELS.zoomShortcut, handler);
    },
  },
  windowControls: {
    platform: process.platform,
    minimize: () => ipcRenderer.send(WINDOW_CONTROL_CHANNELS.action, 'minimize'),
    toggleMaximize: () => ipcRenderer.send(WINDOW_CONTROL_CHANNELS.action, 'toggle-maximize'),
    close: () => ipcRenderer.send(WINDOW_CONTROL_CHANNELS.action, 'close'),
    isMaximized: async () =>
      (await ipcRenderer.invoke(WINDOW_CONTROL_CHANNELS.getMaximized)) === true,
    onMaximizedChanged: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown): void => {
        if (typeof value === 'boolean') listener(value);
      };
      ipcRenderer.on(WINDOW_CONTROL_CHANNELS.maximizedChanged, handler);
      return () => ipcRenderer.removeListener(WINDOW_CONTROL_CHANNELS.maximizedChanged, handler);
    },
  },
  theme: {
    set: async (theme) => {
      if (!isThemeId(theme)) return { saved: false };
      return ipcRenderer.invoke(WINDOW_THEME_CHANNELS.set, theme);
    },
  },
  sideChat: {
    get: (taskId) =>
      invoke(IPC_CHANNELS.sideChatGet, taskIdPayloadSchema, sideChatViewSchema, { taskId }),
    send: (input) =>
      invoke(IPC_CHANNELS.sideChatSend, sideChatSendSchema, sideChatViewSchema, input),
    cancel: (taskId) =>
      invoke(IPC_CHANNELS.sideChatCancel, taskIdPayloadSchema, z.undefined(), { taskId }),
    clear: (taskId) =>
      invoke(IPC_CHANNELS.sideChatClear, taskIdPayloadSchema, sideChatViewSchema, { taskId }),
    subscribe: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, raw: unknown): void => {
        const parsed = sideChatViewSchema.safeParse(raw);
        if (parsed.success) listener(parsed.data);
      };
      ipcRenderer.on(IPC_CHANNELS.sideChatUpdated, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.sideChatUpdated, handler);
    },
  },
  tasks: {
    list: () => invoke(IPC_CHANNELS.tasksList, emptyPayloadSchema, z.array(taskSummarySchema), {}),
    subscribe: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, raw: unknown): void => {
        const parsed = taskSummarySchema.safeParse(raw);
        if (parsed.success) listener(parsed.data);
      };
      ipcRenderer.on(IPC_CHANNELS.tasksUpdated, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.tasksUpdated, handler);
    },
    create: (input = {}) =>
      invoke(IPC_CHANNELS.tasksCreate, taskCreateInputSchema, taskSummarySchema, input),
    messages: (taskId) =>
      invoke(IPC_CHANNELS.tasksMessages, taskIdPayloadSchema, z.array(chatMessageSchema), {
        taskId,
      }),
    rename: (taskId, title) =>
      invoke(IPC_CHANNELS.tasksRename, taskRenameInputSchema, taskSummarySchema, { taskId, title }),
    setPinned: (taskId, pinned) =>
      invoke(IPC_CHANNELS.tasksSetPinned, taskPinnedInputSchema, taskSummarySchema, {
        taskId,
        pinned,
      }),
    setArchived: (taskId, archived) =>
      invoke(IPC_CHANNELS.tasksSetArchived, taskArchivedInputSchema, taskSummarySchema, {
        taskId,
        archived,
      }),
    runningWork: (taskId) =>
      invoke(IPC_CHANNELS.tasksRunningWork, taskIdPayloadSchema, taskRunningWorkSchema.nullable(), {
        taskId,
      }),
    setGoal: (taskId, goal) =>
      invoke(IPC_CHANNELS.tasksSetGoal, taskGoalInputSchema, taskSummarySchema, { taskId, goal }),
    getDraft: (taskId) =>
      invoke(IPC_CHANNELS.tasksGetDraft, taskIdPayloadSchema, z.string(), { taskId }),
    setDraft: (taskId, draft) =>
      invoke(IPC_CHANNELS.tasksSetDraft, taskDraftInputSchema, z.undefined(), { taskId, draft }),
  },
  goals: {
    start: (input) =>
      invoke(IPC_CHANNELS.goalsStart, goalStartInputSchema, goalRunResultSchema, input),
    pause: (taskId) =>
      invoke(IPC_CHANNELS.goalsPause, goalControlInputSchema, taskSummarySchema, { taskId }),
    resume: (taskId, skills = []) =>
      invoke(IPC_CHANNELS.goalsResume, goalResumeInputSchema, goalRunResultSchema, {
        taskId,
        skills,
      }),
    clear: (taskId) =>
      invoke(IPC_CHANNELS.goalsClear, goalControlInputSchema, taskSummarySchema, { taskId }),
  },
  attachments: {
    capability: (taskId) =>
      invoke(
        IPC_CHANNELS.attachmentsCapability,
        taskIdPayloadSchema,
        imageAttachmentCapabilitySchema,
        { taskId },
      ),
    pick: (taskId) =>
      invoke(
        IPC_CHANNELS.attachmentsPick,
        taskIdPayloadSchema,
        imageAttachmentMetadataSchema.nullable(),
        { taskId },
      ),
    paste: (taskId) => {
      // Main reads the OS clipboard for this call, so the page cannot be allowed to make it at
      // will. Only a `paste` the user agent marked trusted arms the gate, and only in this isolated
      // world — see createTrustedImagePasteGate.
      if (!trustedImagePaste.consume())
        return Promise.reject(
          new Error('画像の貼り付けは、入力欄でのCtrl+V / Cmd+Vからのみ実行できます'),
        );
      return invoke(
        IPC_CHANNELS.attachmentsPaste,
        taskIdPayloadSchema,
        imageAttachmentMetadataSchema.nullable(),
        { taskId },
      );
    },
    subscribeDrop: (listener) => imageDropCapture?.subscribe(listener) ?? (() => undefined),
    listDraft: (taskId) =>
      invoke(
        IPC_CHANNELS.attachmentsListDraft,
        taskIdPayloadSchema,
        imageAttachmentMetadataListSchema,
        { taskId },
      ),
    preview: (input) =>
      invoke(
        IPC_CHANNELS.attachmentsPreview,
        imageAttachmentPreviewInputSchema,
        imageAttachmentPreviewSchema,
        input,
      ),
    remove: (input) =>
      invoke(
        IPC_CHANNELS.attachmentsRemove,
        imageAttachmentRemoveInputSchema,
        z.undefined(),
        input,
      ),
  },
  projects: {
    list: () =>
      invoke(IPC_CHANNELS.projectsList, emptyPayloadSchema, z.array(projectSummarySchema), {}),
    pickFolders: () =>
      invoke(
        IPC_CHANNELS.projectsPickFolders,
        emptyPayloadSchema,
        projectFolderPickerResultSchema,
        {},
      ),
    folders: {
      list: (input) =>
        invoke(
          IPC_CHANNELS.projectsFoldersList,
          projectFoldersListInputSchema,
          z.array(projectFolderSchema),
          input,
        ),
      replace: (input) =>
        invoke(
          IPC_CHANNELS.projectsFoldersReplace,
          projectFoldersReplaceInputSchema,
          projectSummarySchema,
          input,
        ),
    },
    get: (input) =>
      invoke(
        IPC_CHANNELS.projectsGet,
        projectGetInputSchema,
        projectInstructionResultSchema,
        input,
      ),
    setInstruction: (input) =>
      invoke(
        IPC_CHANNELS.projectsSetInstruction,
        projectInstructionSetInputSchema,
        projectInstructionResultSchema,
        input,
      ),
    listContextManifests: (input) =>
      invoke(
        IPC_CHANNELS.projectsListContextManifests,
        projectContextManifestsListInputSchema,
        z.array(projectContextManifestSummarySchema),
        input,
      ),
    getContextManifest: (input) =>
      invoke(
        IPC_CHANNELS.projectsGetContextManifest,
        projectContextManifestGetInputSchema,
        projectContextManifestSchema,
        input,
      ),
    references: {
      list: (input) =>
        invoke(
          IPC_CHANNELS.projectsReferencesList,
          projectReferencesListInputSchema,
          z.array(projectReferenceSchema),
          input,
        ),
      pick: (input) =>
        invoke(
          IPC_CHANNELS.projectsReferencesPick,
          projectReferencePickInputSchema,
          projectReferenceSchema.nullable(),
          input,
        ),
      add: (input) =>
        invoke(
          IPC_CHANNELS.projectsReferencesAdd,
          projectReferenceAddInputSchema,
          projectReferenceSchema,
          input,
        ),
      update: (input) =>
        invoke(
          IPC_CHANNELS.projectsReferencesUpdate,
          projectReferenceUpdateInputSchema,
          projectReferenceSchema,
          input,
        ),
      remove: (input) =>
        invoke(
          IPC_CHANNELS.projectsReferencesRemove,
          projectReferenceRemoveInputSchema,
          z.undefined(),
          input,
        ),
    },
    memories: {
      list: (input) =>
        invoke(
          IPC_CHANNELS.projectsMemoriesList,
          projectMemoriesListInputSchema,
          z.array(projectMemorySchema),
          input,
        ),
      createFromTurn: (input) =>
        invoke(
          IPC_CHANNELS.projectsMemoriesCreate,
          projectMemoryCreateInputSchema,
          projectMemorySchema,
          input,
        ),
      update: (input) =>
        invoke(
          IPC_CHANNELS.projectsMemoriesUpdate,
          projectMemoryUpdateInputSchema,
          projectMemorySchema,
          input,
        ),
    },
    create: (input) =>
      invoke(IPC_CHANNELS.projectsCreate, projectCreateInputSchema, projectSummarySchema, input),
    update: (input) =>
      invoke(IPC_CHANNELS.projectsUpdate, projectUpdateInputSchema, projectSummarySchema, input),
    assignTask: (input) =>
      invoke(
        IPC_CHANNELS.projectsAssignTask,
        projectAssignTaskInputSchema,
        taskSummarySchema,
        input,
      ),
    unassignTask: (input) =>
      invoke(
        IPC_CHANNELS.projectsUnassignTask,
        projectUnassignTaskInputSchema,
        taskSummarySchema,
        input,
      ),
  },
  teams: {
    promote: (taskId) =>
      invoke(IPC_CHANNELS.teamsPromote, taskIdPayloadSchema, teamSummarySchema, { taskId }),
    get: (taskId) =>
      invoke(IPC_CHANNELS.teamsGet, taskIdPayloadSchema, teamDetailSchema.nullable(), { taskId }),
    updatePolicy: (input) =>
      invoke(IPC_CHANNELS.teamsUpdatePolicy, teamPolicyUpdateInputSchema, teamDetailSchema, input),
    hireWorker: (input) =>
      invoke(IPC_CHANNELS.teamsHireWorker, teamHireWorkerInputSchema, workerSummarySchema, input),
    resumeMission: (input) =>
      invoke(
        IPC_CHANNELS.teamsResumeMission,
        teamResumeMissionInputSchema,
        teamMissionSummarySchema,
        input,
      ),
    resumeExecution: (input) =>
      invoke(
        IPC_CHANNELS.teamsResumeExecution,
        teamResumeExecutionInputSchema,
        teamDetailSchema,
        input,
      ),
    resumeExecutionIntegration: (input) =>
      invoke(
        IPC_CHANNELS.teamsResumeExecutionIntegration,
        teamResumeExecutionIntegrationInputSchema,
        teamDetailSchema,
        input,
      ),
    continuePastLimit: (input) =>
      invoke(
        IPC_CHANNELS.teamsContinuePastLimit,
        teamContinuePastLimitInputSchema,
        teamDetailSchema,
        input,
      ),
    endAtLimit: (input) =>
      invoke(IPC_CHANNELS.teamsEndAtLimit, teamEndAtLimitInputSchema, teamDetailSchema, input),
    switchLimitRule: (input) =>
      invoke(
        IPC_CHANNELS.teamsSwitchLimitRule,
        teamSwitchLimitRuleInputSchema,
        teamDetailSchema,
        input,
      ),
    listRetainedWorktrees: (taskId, cursor) =>
      invoke(
        IPC_CHANNELS.teamsListRetainedWorktrees,
        teamRetainedWorktreeListInputSchema,
        teamRetainedWorktreeListSchema,
        { taskId, ...(cursor === undefined ? {} : { cursor }) },
      ),
    inspectRetainedWorktree: (input) =>
      invoke(
        IPC_CHANNELS.teamsInspectRetainedWorktree,
        teamRetainedWorktreeRefSchema,
        teamRetainedWorktreeInspectionSchema,
        input,
      ),
    openRetainedWorktree: (input) =>
      invoke(
        IPC_CHANNELS.teamsOpenRetainedWorktree,
        teamRetainedWorktreeRefSchema,
        z.undefined(),
        input,
      ),
    discardRetainedWorktree: (input) =>
      invoke(
        IPC_CHANNELS.teamsDiscardRetainedWorktree,
        teamRetainedWorktreeRefSchema,
        teamRetainedWorktreeListSchema,
        input,
      ),
    sendToWorker: (input) =>
      invoke(IPC_CHANNELS.teamsSend, teamSendMessageInputSchema, teamMessageSummarySchema, input),
    stopWorker: (input) =>
      invoke(IPC_CHANNELS.teamsStopWorker, teamWorkerRefSchema, workerSummarySchema, input),
    stopAll: (taskId) =>
      invoke(IPC_CHANNELS.teamsStopAll, taskIdPayloadSchema, teamDetailSchema, { taskId }),
    getAutoContinue: (taskId) =>
      invoke(IPC_CHANNELS.teamsAutoContinueGet, taskIdPayloadSchema, teamAutoContinueStateSchema, {
        taskId,
      }),
    controlAutoContinue: (input) =>
      invoke(
        IPC_CHANNELS.teamsAutoContinueControl,
        teamAutoContinueControlInputSchema,
        teamAutoContinueStateSchema,
        input,
      ),
    onAutoContinueChanged: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, raw: unknown) => {
        const state = teamAutoContinueStateSchema.safeParse(raw);
        if (state.success) listener(state.data);
      };
      ipcRenderer.on(IPC_CHANNELS.teamsAutoContinueChanged, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.teamsAutoContinueChanged, handler);
    },
    subscribe: (taskId, listener, onError) => {
      const subscriptionId = globalThis.crypto.randomUUID();
      const input = { taskId, subscriptionId };
      const buffer = createTeamSubscriptionBuffer(listener);
      let disposed = false;
      const eventSchema = z.object({ taskId: z.string(), event: teamEventSchema }).strict();
      const handler = (_event: Electron.IpcRendererEvent, raw: unknown) => {
        const parsed = eventSchema.safeParse(raw);
        if (parsed.success && parsed.data.taskId === taskId) buffer.push(parsed.data.event);
      };
      ipcRenderer.on(IPC_CHANNELS.teamsEvent, handler);
      void invoke(
        IPC_CHANNELS.teamsSubscribe,
        teamSubscriptionInputSchema,
        teamSubscriptionSnapshotSchema,
        input,
      )
        .then((snapshot) => {
          if (disposed) {
            void invoke(
              IPC_CHANNELS.teamsUnsubscribe,
              teamSubscriptionInputSchema,
              z.undefined(),
              input,
            ).catch(() => undefined);
            return;
          }
          buffer.activate(snapshot);
        })
        .catch(() => {
          buffer.dispose();
          ipcRenderer.removeListener(IPC_CHANNELS.teamsEvent, handler);
          if (!disposed) onError?.();
        });
      return () => {
        if (disposed) return;
        disposed = true;
        buffer.dispose();
        ipcRenderer.removeListener(IPC_CHANNELS.teamsEvent, handler);
        void invoke(
          IPC_CHANNELS.teamsUnsubscribe,
          teamSubscriptionInputSchema,
          z.undefined(),
          input,
        ).catch(() => undefined);
      };
    },
    getCanvasView: (taskId) =>
      invoke(IPC_CHANNELS.teamsGetCanvasView, taskIdPayloadSchema, canvasViewSchema.nullable(), {
        taskId,
      }),
    saveCanvasView: (input) =>
      invoke(
        IPC_CHANNELS.teamsSaveCanvasView,
        canvasViewSaveInputSchema,
        canvasViewSaveResultSchema,
        input,
      ),
  },
  workspace: {
    get: (taskId) =>
      invoke(IPC_CHANNELS.workspaceGet, taskIdPayloadSchema, workspaceSelectionSchema, { taskId }),
    getEffective: (taskId) =>
      invoke(IPC_CHANNELS.workspaceGetEffective, taskIdPayloadSchema, effectiveWorkspaceSetSchema, {
        taskId,
      }),
    select: (taskId) =>
      invoke(IPC_CHANNELS.workspaceSelect, taskIdPayloadSchema, workspaceSelectionSchema, {
        taskId,
      }),
  },
  webSearch: {
    eligibility: (input) =>
      invoke(
        IPC_CHANNELS.webSearchEligibility,
        webSearchEligibilityInputSchema,
        webSearchEligibilitySchema,
        input,
      ),
    start: (input) =>
      invoke(IPC_CHANNELS.webSearchStart, webSearchStartSchema, webSearchResultSchema, input),
    cancel: (input) =>
      invoke(IPC_CHANNELS.webSearchCancel, webSearchCancelSchema, z.undefined(), input),
    history: (taskId) =>
      invoke(IPC_CHANNELS.webSearchHistory, taskIdPayloadSchema, webSearchHistoryRowsSchema, {
        taskId,
      }),
  },
  modelSupplement: {
    start: (input) =>
      invoke(
        IPC_CHANNELS.modelSupplementStart,
        modelSupplementStartSchema,
        modelSupplementResultSchema,
        input,
      ),
    cancel: (input) =>
      invoke(IPC_CHANNELS.modelSupplementCancel, modelSupplementCancelSchema, z.undefined(), input),
    history: (taskId) =>
      invoke(IPC_CHANNELS.modelSupplementHistory, taskIdPayloadSchema, modelSupplementRowsSchema, {
        taskId,
      }),
    unstarted: (input) =>
      invoke(IPC_CHANNELS.unstartedTask, unstartedTaskSchema, taskSummarySchema.nullable(), input),
  },
  contextPreview: {
    estimate: async (input) => {
      const { taskId, connectionId, modelId, generation } = input;
      const result = await invoke(
        IPC_CHANNELS.contextPreview,
        contextPreviewInputSchema,
        contextPreviewResultSchema,
        input,
      );
      if (
        result.taskId !== taskId ||
        result.connectionId !== connectionId ||
        result.modelId !== modelId ||
        result.generation !== generation
      )
        throw new Error('Mismatched context preview');
      return result;
    },
  },
  contextInput: {
    subscribe: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, raw: unknown) => {
        const parsed = contextInputEventSchema.safeParse(raw);
        if (parsed.success) listener(parsed.data);
      };
      ipcRenderer.on(IPC_CHANNELS.contextInputEvent, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.contextInputEvent, handler);
    },
  },
  reasoning: {
    // Push-only, and unfiltered by taskId here on purpose: the batch carries its own taskId/turnId
    // and the store decides relevance, mirroring how the Team subscription is shaped. Unknown
    // payloads are dropped by `safeParse` exactly as the other subscriptions do.
    subscribe: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, raw: unknown) => {
        const parsed = reasoningBatchSchema.safeParse(raw);
        if (parsed.success) listener(parsed.data);
      };
      ipcRenderer.on(IPC_CHANNELS.reasoningEvent, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.reasoningEvent, handler);
    },
  },
  runtime: {
    // Push-only channel, unlike every `invoke` here: Runtime liveness is a transient property of the
    // current process (issue #9), so it is never persisted and never replayed. Unknown payloads are
    // dropped by `safeParse` exactly like the Turn/Team subscriptions do.
    subscribeStatus: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, raw: unknown) => {
        const parsed = runtimeStatusSchema.safeParse(raw);
        if (parsed.success) listener(parsed.data);
      };
      ipcRenderer.on(IPC_CHANNELS.runtimeStatusEvent, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.runtimeStatusEvent, handler);
    },
    getFailureDiagnostic: (input) =>
      invoke(
        IPC_CHANNELS.runtimeFailureDiagnosticGet,
        runtimeFailureDiagnosticQuerySchema,
        runtimeFailureDiagnosticExportSchema,
        input,
      ),
  },
  updates: {
    subscribeInstallState: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, raw: unknown) => {
        const parsed = updateInstallStateSchema.safeParse(raw);
        if (parsed.success) listener(parsed.data);
      };
      ipcRenderer.on(IPC_CHANNELS.updateInstallStateEvent, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.updateInstallStateEvent, handler);
    },
    getInstallState: async () =>
      updateInstallStateSchema.parse(await ipcRenderer.invoke(IPC_CHANNELS.updateGetInstallState)),
    restartToInstall: async () => {
      await ipcRenderer.invoke(IPC_CHANNELS.updateRestartToInstall);
    },
    subscribeHealth: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, raw: unknown) => {
        const parsed = updateHealthSchema.safeParse(raw);
        if (parsed.success) listener(parsed.data);
      };
      ipcRenderer.on(IPC_CHANNELS.updateHealthEvent, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.updateHealthEvent, handler);
    },
    checkNow: async () =>
      updateCheckResultSchema.parse(await ipcRenderer.invoke(IPC_CHANNELS.updateCheckNow)),
    openManualUpdate: () => ipcRenderer.send(IPC_CHANNELS.updateOpenManual),
    openUpdateLog: () => ipcRenderer.send(IPC_CHANNELS.updateOpenLog),
  },
  desktopControl: {
    // Push-only, like `updates.subscribeHealth`: Main sends each change, unknown payloads are dropped.
    subscribeActivity: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, raw: unknown) => {
        const parsed = desktopControlActivitySchema.safeParse(raw);
        if (parsed.success) listener(parsed.data);
      };
      ipcRenderer.on(IPC_CHANNELS.desktopControlActivityEvent, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.desktopControlActivityEvent, handler);
    },
    getPermissions: async () =>
      desktopControlPermissionsSchema.parse(
        await ipcRenderer.invoke(IPC_CHANNELS.desktopControlGetPermissions),
      ),
    // Only the pane's name crosses IPC; Main holds the System Settings URLs.
    openPermissionSettings: (pane) =>
      ipcRenderer.send(
        IPC_CHANNELS.desktopControlOpenPermissionSettings,
        desktopControlPermissionPaneSchema.parse(pane),
      ),
  },
  fileEdits: {
    // Push-only, mirroring `reasoning` above: the frame carries its own taskId/turnId and the store
    // decides relevance. Unknown payloads are dropped by `safeParse` like every other subscription.
    subscribe: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, raw: unknown) => {
        const parsed = fileEditFrameSchema.safeParse(raw);
        if (parsed.success) listener(parsed.data);
      };
      ipcRenderer.on(IPC_CHANNELS.fileEditEvent, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.fileEditEvent, handler);
    },
  },
  files: {
    list: (taskId) =>
      invoke(IPC_CHANNELS.filesList, taskIdPayloadSchema, z.array(fileChangeRecordSchema), {
        taskId,
      }),
    pick: (taskId) =>
      invoke(IPC_CHANNELS.filesPick, taskIdPayloadSchema, fileOpenResultSchema.nullable(), {
        taskId,
      }),
    open: (taskId, rootId, path) =>
      invoke(IPC_CHANNELS.filesOpen, filePathPayloadSchema, fileOpenResultSchema, {
        taskId,
        rootId,
        path,
      }),
    recover: (taskId, rootId, path) =>
      invoke(IPC_CHANNELS.filesRecover, filePathPayloadSchema, fileOpenResultSchema, {
        taskId,
        rootId,
        path,
      }),
    // `invoke` already mints an operationId per call, which is what makes the save idempotent on the
    // Main side if the same request is retried.
    save: (input) =>
      invoke(IPC_CHANNELS.filesSave, fileSaveInputSchema, fileSaveResultSchema, input),
  },
  images: {
    list: (taskId) =>
      invoke(IPC_CHANNELS.imagesList, taskIdPayloadSchema, z.array(generatedImageSchema), {
        taskId,
      }),
    read: (imageId) =>
      invoke(IPC_CHANNELS.imagesRead, generatedImageRefSchema, generatedImageBytesSchema, {
        imageId,
      }),
  },
  settings: {
    getRuntime: (taskId) =>
      invoke(
        IPC_CHANNELS.settingsGetRuntime,
        runtimeSettingsGetInputSchema,
        runtimeSettingsSchema,
        taskId === undefined ? {} : { taskId },
      ),
    refreshRuntimeDetection: () =>
      invoke(IPC_CHANNELS.settingsRefreshRuntimeDetection, emptyPayloadSchema, z.undefined(), {}),
    setRuntime: (kind, taskId) =>
      invoke(
        IPC_CHANNELS.settingsSetRuntime,
        runtimeSetInputSchema,
        z.undefined(),
        taskId === undefined ? { kind } : { kind, taskId },
      ),
    setModel: (model, taskId) =>
      invoke(
        IPC_CHANNELS.settingsSetModel,
        runtimeModelSetInputSchema,
        z.undefined(),
        taskId === undefined ? { model } : { model, taskId },
      ),
    setEffort: (effort) =>
      invoke(IPC_CHANNELS.settingsSetEffort, runtimeEffortSetInputSchema, z.undefined(), {
        effort,
      }),
    // Separate from setEffort because the two providers do not share a value space: Claude's is a
    // fixed enum, Codex's is whatever the selected model advertises (issue #6). Main validates the
    // level against that model's set and rejects an unsupported one, since Codex fails the whole
    // turn rather than falling back.
    setCodexEffort: (effort, taskId) =>
      invoke(
        IPC_CHANNELS.settingsSetCodexEffort,
        runtimeCodexEffortSetInputSchema,
        z.undefined(),
        taskId === undefined ? { effort } : { effort, taskId },
      ),
    getTeamModelResearch: () =>
      invoke(
        IPC_CHANNELS.settingsGetTeamModelResearch,
        emptyPayloadSchema,
        teamModelResearchSettingsSchema,
        {},
      ),
    setTeamModelResearch: (input) =>
      invoke(
        IPC_CHANNELS.settingsSetTeamModelResearch,
        teamModelResearchSettingsSetInputSchema,
        z.undefined(),
        input,
      ),
    getTeamConcurrency: () =>
      invoke(
        IPC_CHANNELS.settingsGetTeamConcurrency,
        emptyPayloadSchema,
        teamConcurrencySettingsSchema,
        {},
      ),
    setTeamConcurrency: (input) =>
      invoke(
        IPC_CHANNELS.settingsSetTeamConcurrency,
        teamConcurrencySettingsSetInputSchema,
        z.undefined(),
        input,
      ),
    getTeamModelSelectionGuidance: () =>
      invoke(
        IPC_CHANNELS.settingsGetTeamModelSelectionGuidance,
        emptyPayloadSchema,
        teamModelSelectionGuidanceSchema,
        {},
      ),
    setTeamModelSelectionGuidance: (input) =>
      invoke(
        IPC_CHANNELS.settingsSetTeamModelSelectionGuidance,
        teamModelSelectionGuidanceSetInputSchema,
        z.undefined(),
        input,
      ),
    getTeamUsageMode: () =>
      invoke(
        IPC_CHANNELS.settingsGetTeamUsageMode,
        emptyPayloadSchema,
        teamUsageModeStateSchema,
        {},
      ),
    setTeamUsageMode: (input) =>
      invoke(
        IPC_CHANNELS.settingsSetTeamUsageMode,
        teamUsageModeStateSchema,
        teamUsageModeStateSchema,
        input,
      ),
    getTeamAutoContinue: () =>
      invoke(
        IPC_CHANNELS.settingsGetTeamAutoContinue,
        emptyPayloadSchema,
        teamAutoContinueSettingSchema,
        {},
      ),
    setTeamAutoContinue: (input) =>
      invoke(
        IPC_CHANNELS.settingsSetTeamAutoContinue,
        teamAutoContinueSettingSchema,
        teamAutoContinueSettingSchema,
        input,
      ),
    getSprintCoderPrePrompt: () =>
      invoke(
        IPC_CHANNELS.settingsGetSprintCoderPrePrompt,
        emptyPayloadSchema,
        sprintCoderPrePromptSchema,
        {},
      ),
    setSprintCoderPrePrompt: (input) =>
      invoke(
        IPC_CHANNELS.settingsSetSprintCoderPrePrompt,
        sprintCoderPrePromptSetInputSchema,
        z.undefined(),
        input,
      ),
    getAssistantPreferences: () =>
      invoke(
        IPC_CHANNELS.settingsGetAssistantPreferences,
        emptyPayloadSchema,
        assistantPreferencesStateSchema,
        {},
      ),
    setAssistantPreferences: (input) =>
      invoke(
        IPC_CHANNELS.settingsSetAssistantPreferences,
        assistantPreferencesSetInputSchema,
        assistantPreferencesSetResultSchema,
        input,
      ),
    getTeamModelSettings: () =>
      invoke(
        IPC_CHANNELS.settingsGetTeamModelSettings,
        emptyPayloadSchema,
        teamModelSettingsSchema,
        {},
      ),
    setTeamModelRestriction: (input) =>
      invoke(
        IPC_CHANNELS.settingsSetTeamModelRestriction,
        teamModelRestrictionSetInputSchema,
        z.undefined(),
        input,
      ),
    getDefaultTeamPolicy: () =>
      invoke(IPC_CHANNELS.settingsGetDefaultTeamPolicy, emptyPayloadSchema, teamPolicySchema, {}),
    setDefaultTeamPolicy: (policy) =>
      invoke(IPC_CHANNELS.settingsSetDefaultTeamPolicy, teamPolicySchema, z.undefined(), policy),
  },
  settingsProposals: {
    get: (taskId) =>
      invoke(
        IPC_CHANNELS.settingsProposalsGet,
        taskIdPayloadSchema,
        settingsProposalViewSchema.nullable(),
        { taskId },
      ),
    decide: (input) =>
      invoke(
        IPC_CHANNELS.settingsProposalsDecide,
        settingsProposalDecisionSchema,
        z.undefined(),
        input,
      ),
    dismiss: (input) =>
      invoke(
        IPC_CHANNELS.settingsProposalsDismiss,
        settingsProposalDismissSchema,
        z.undefined(),
        input,
      ),
    subscribe: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, raw: unknown) => {
        const view = settingsProposalViewSchema.safeParse(raw);
        if (view.success) listener(view.data);
      };
      ipcRenderer.on(IPC_CHANNELS.settingsProposalsUpdated, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.settingsProposalsUpdated, handler);
    },
    subscribeCleared: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, raw: unknown) => {
        const cleared = settingsProposalClearedSchema.safeParse(raw);
        if (cleared.success) listener(cleared.data);
      };
      ipcRenderer.on(IPC_CHANNELS.settingsProposalsCleared, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.settingsProposalsCleared, handler);
    },
  },
  skills: {
    list: (taskId?: string) =>
      invoke(
        IPC_CHANNELS.skillsList,
        skillCatalogRequestSchema,
        skillCatalogSchema,
        taskId === undefined ? {} : { taskId },
      ),
    getDraftSelection: (taskId) =>
      invoke(IPC_CHANNELS.skillsGetDraftSelection, taskIdPayloadSchema, turnSkillSelectionsSchema, {
        taskId,
      }),
    setDraftSelection: (taskId, skills) =>
      invoke(IPC_CHANNELS.skillsSetDraftSelection, taskSkillSelectionInputSchema, z.undefined(), {
        taskId,
        skills,
      }),
    importFolder: () =>
      invoke(
        IPC_CHANNELS.skillsImportFolder,
        emptyPayloadSchema,
        skillCatalogItemSchema.nullable(),
        {},
      ),
    removeCreated: (skillId, digest) =>
      invoke(IPC_CHANNELS.skillsRemoveCreated, createdSkillMutationInputSchema, z.undefined(), {
        skillId,
        digest,
      }),
    setCreatedEnabled: (skillId, digest, enabled) =>
      invoke(IPC_CHANNELS.skillsSetCreatedEnabled, createdSkillEnabledInputSchema, z.undefined(), {
        skillId,
        digest,
        enabled,
      }),
    setActivationPolicy: (ref, policy) =>
      invoke(
        IPC_CHANNELS.skillsSetActivationPolicy,
        skillActivationPolicyInputSchema,
        z.undefined(),
        { ref, policy },
      ),
    exportCreated: (skillId, digest, format = 'original') =>
      invoke(IPC_CHANNELS.skillsExportCreated, skillExportInputSchema, z.string().nullable(), {
        skillId,
        digest,
        format,
      }),
  },
  models: {
    query: (input) =>
      invoke(
        IPC_CHANNELS.modelsCatalogQuery,
        modelCatalogQueryInputSchema,
        modelCatalogQueryResultSchema,
        input,
      ),
    setSelection: (taskId, selection) =>
      invoke(
        IPC_CHANNELS.modelsSetSelection,
        modelCatalogSelectionSetInputSchema,
        modelSelectionSchema,
        { taskId, selection },
      ),
  },
  providers: {
    listConnections: () =>
      invoke(
        IPC_CHANNELS.providersListConnections,
        emptyPayloadSchema,
        z.array(providerConnectionViewSchema),
        {},
      ),
    listProfiles: () =>
      invoke(
        IPC_CHANNELS.providersListProfiles,
        emptyPayloadSchema,
        z.array(providerProfileSchema),
        {},
      ),
    createOpenAIConnection: (input) =>
      invoke(
        IPC_CHANNELS.providersCreateOpenAIConnection,
        openAIConnectionCreateInputSchema,
        providerConnectionSchema,
        input,
      ),
    createOpenRouterConnection: (input) =>
      invoke(
        IPC_CHANNELS.providersCreateOpenRouterConnection,
        openRouterConnectionCreateInputSchema,
        providerConnectionSchema,
        input,
      ),
    createOrcaRouterConnection: (input) =>
      invoke(
        IPC_CHANNELS.providersCreateOrcaRouterConnection,
        orcaRouterConnectionCreateInputSchema,
        providerConnectionSchema,
        input,
      ),
    createAnthropicConnection: (input) =>
      invoke(
        IPC_CHANNELS.providersCreateAnthropicConnection,
        anthropicConnectionCreateInputSchema,
        providerConnectionSchema,
        input,
      ),
    createGeminiConnection: (input) =>
      invoke(
        IPC_CHANNELS.providersCreateGeminiConnection,
        geminiConnectionCreateInputSchema,
        providerConnectionSchema,
        input,
      ),
    createXAIConnection: (input) =>
      invoke(
        IPC_CHANNELS.providersCreateXAIConnection,
        xAIConnectionCreateInputSchema,
        providerConnectionSchema,
        input,
      ),
    createProfileConnection: (input) =>
      invoke(
        IPC_CHANNELS.providersCreateProfileConnection,
        providerProfileConnectionCreateInputSchema,
        providerConnectionSchema,
        input,
      ),
    verifyConnection: (connectionId) =>
      invoke(
        IPC_CHANNELS.providersVerifyConnection,
        z.object({ connectionId: connectionIdSchema }).strict(),
        providerConnectionSchema,
        { connectionId },
      ),
    lowerRateLimits: (input) =>
      invoke(
        IPC_CHANNELS.providersLowerRateLimits,
        providerConnectionRateLimitLowerInputSchema,
        providerConnectionSchema,
        input,
      ),
    setWebSearchEndpoint: (input) =>
      invoke(
        IPC_CHANNELS.providersSetWebSearchEndpoint,
        providerConnectionWebSearchEndpointUpdateInputSchema,
        providerConnectionSchema,
        input,
      ),
    setAutomaticModelRelease: (input) =>
      invoke(
        IPC_CHANNELS.providersSetAutomaticModelRelease,
        providerConnectionModelReleaseUpdateInputSchema,
        providerConnectionSchema,
        input,
      ),
  },
  permissions: {
    reviewProjectRules: (taskId) =>
      invoke(IPC_CHANNELS.permissionsReviewProjectRules, taskIdPayloadSchema, z.string(), {
        taskId,
      }),
    get: (taskId) =>
      invoke(IPC_CHANNELS.permissionsGet, taskIdPayloadSchema, permissionSettingsSchema, {
        taskId,
      }),
    set: (taskId, preset, expectedPolicyEpoch) =>
      invoke(IPC_CHANNELS.permissionsSet, permissionSetInputSchema, permissionSettingsSchema, {
        taskId,
        preset,
        expectedPolicyEpoch,
      }),
  },
  approvals: {
    listPending: (taskId) =>
      invoke(
        IPC_CHANNELS.approvalsListPending,
        taskIdPayloadSchema,
        z.array(approvalSummarySchema),
        {
          taskId,
        },
      ),
    listRecent: (taskId) =>
      invoke(
        IPC_CHANNELS.approvalsListRecent,
        taskIdPayloadSchema,
        z.array(approvalSummarySchema),
        { taskId },
      ),
    resolve: (input) =>
      invoke(
        IPC_CHANNELS.approvalsResolve,
        approvalResolveInputSchema,
        approvalSummarySchema,
        input,
      ),
  },
  commands: {
    list: (taskId) =>
      invoke(IPC_CHANNELS.commandsList, taskIdPayloadSchema, z.array(commandSummarySchema), {
        taskId,
      }),
    outputPage: (input) =>
      invoke(
        IPC_CHANNELS.commandsOutputPage,
        commandOutputPageInputSchema,
        commandOutputPageSchema,
        input,
      ),
    outputTail: (input) =>
      invoke(
        IPC_CHANNELS.commandsOutputTail,
        commandOutputTailInputSchema,
        commandOutputPageSchema,
        input,
      ),
    stopTask: (taskId) =>
      invoke(IPC_CHANNELS.commandsStopTask, taskIdPayloadSchema, taskRunningWorkSchema.nullable(), {
        taskId,
      }),
  },
  turns: {
    readPersistentHistory: (taskId) =>
      invoke(
        IPC_CHANNELS.turnsReadPersistentHistory,
        taskIdPayloadSchema,
        z
          .array(persistentHistoryEntrySchema)
          .refine((entries) => entries.every(({ acceptance }) => acceptance.taskId === taskId)),
        { taskId },
      ),
    listModelComparisons: (taskId) =>
      invoke(
        IPC_CHANNELS.turnsListModelComparisons,
        taskIdPayloadSchema,
        z
          .array(turnModelComparisonSchema)
          .refine((entries) => entries.every((entry) => entry.taskId === taskId)),
        { taskId },
      ),
    start: (input) =>
      invoke(IPC_CHANNELS.turnsStart, turnStartInputSchema, turnStartResultSchema, {
        ...input,
        skills: input.skills ?? [],
      }),
    queue: (input) =>
      invoke(IPC_CHANNELS.turnsQueue, turnQueueInputSchema, turnQueueResultSchema, input),
    steer: (input) => invoke(IPC_CHANNELS.turnsSteer, turnSteerInputSchema, z.undefined(), input),
    stopAndSend: (input) =>
      invoke(IPC_CHANNELS.turnsStopAndSend, turnStopAndSendInputSchema, z.undefined(), input),
    cancel: (input) =>
      invoke(IPC_CHANNELS.turnsCancel, turnCancelInputSchema, z.undefined(), input),
    snapshot: (taskId) =>
      invoke(IPC_CHANNELS.turnsSnapshot, taskIdPayloadSchema, turnSnapshotSchema, { taskId }),
    subscribe: (taskId, cb, opts) => {
      const requestId = crypto.randomUUID();
      let active = true;
      let port: MessagePort | undefined;
      const listener = (event: Electron.IpcRendererEvent, raw: unknown): void => {
        if (!isPortResponse(raw, requestId, taskId)) return;
        ipcRenderer.removeListener(IPC_CHANNELS.turnsPort, listener);
        const received = event.ports[0];
        if (received === undefined) return;
        port = received;
        if (!active) {
          port.close();
          return;
        }
        port.onmessage = (message: MessageEvent<unknown>) => {
          const parsed = turnEventSchema.safeParse(message.data);
          if (active && parsed.success && parsed.data.taskId === taskId) cb(parsed.data);
        };
        port.start();
      };
      ipcRenderer.on(IPC_CHANNELS.turnsPort, listener);
      const payload =
        opts?.afterSeq === undefined ? { taskId } : { taskId, afterSeq: opts.afterSeq };
      void invokeEnvelope(
        IPC_CHANNELS.turnsSubscribe,
        turnSubscriptionInputSchema,
        z.undefined(),
        payload,
        requestId,
        crypto.randomUUID(),
      ).catch(() => {
        active = false;
        ipcRenderer.removeListener(IPC_CHANNELS.turnsPort, listener);
        port?.close();
      });
      return () => {
        if (!active) return;
        active = false;
        // Keep the correlated listener until a pending transfer arrives so it can close the port.
        if (port !== undefined) ipcRenderer.removeListener(IPC_CHANNELS.turnsPort, listener);
        port?.postMessage({ type: 'unsubscribe' });
        port?.close();
      };
    },
  },
};

function isPortResponse(value: unknown, requestId: string, taskId: string): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'requestId' in value &&
    value.requestId === requestId &&
    'taskId' in value &&
    value.taskId === taskId
  );
}

/**
 * The theme Main keeps for this profile. Asked synchronously, once, because the answer has to be on
 * the page before anything is drawn: an asynchronous answer would arrive after the first frame, and
 * that frame would show the default theme. Main answers from memory. Any failure is the default
 * theme, never a page that does not start.
 */
function storedTheme(): ThemeId {
  try {
    return themeOrDefault(ipcRenderer.sendSync(WINDOW_THEME_CHANNELS.get));
  } catch {
    return DEFAULT_THEME;
  }
}

if (typeof document !== 'undefined') applyThemeBeforeFirstPaint(storedTheme(), document);

contextBridge.exposeInMainWorld('sprintCoder', api);
