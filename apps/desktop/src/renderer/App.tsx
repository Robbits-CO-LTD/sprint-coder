import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import './index.css';
import './themes.css';
import './sidebar.css';
import './setup.css';
import { showUnassignedTaskWorkspaceNote, useAppStore } from './store/appStore';
import { Sidebar } from './components/Sidebar';
import { TaskHeader } from './components/TaskHeader';
import { GraphPanel } from './components/GraphPanel';
import { SideChatPanel } from './components/SideChat/SideChatPanel';
import { TimelineSelection } from './components/SideChat/TimelineSelection';
import { receiveSideChat, sideChatShortcut } from './components/SideChat/actions';
import { SurfaceLayer, captureSurfaceState } from './components/ChatSurface/SurfaceLayer';
import type { CapturedSurfaceState } from './components/ChatSurface/SurfaceLayer';
import { TeamCanvas } from './components/TeamCanvas/TeamCanvas';
import type { TeamCanvasHandle } from './components/TeamCanvas/TeamCanvas';
import { TeamListView } from './components/TeamListView';
import { LiveStageHost } from './components/LiveStage/LiveStageHost';
import { offerExampleDraft } from './components/LiveStage/example-draft';
import { StageStart } from './components/LiveStage/StageStart';
import {
  dismissStage,
  openStage,
  useStageChoice,
  useStageOverInput,
} from './lib/live-stage-preference';
import { SettingsDialog } from './components/SettingsDialog';
import { OPEN_PROVIDER_SETTINGS_EVENT } from './lib/settings-navigation';
import { TaskBoundaryProvider } from './components/TaskBoundary';
import { AppTitlebar } from './components/AppTitlebar';
import { SidebarResizer } from './components/SidebarResizer';
import { List, Plus } from './components/icons';
import { useMediaQuery } from './lib/useMediaQuery';
import type { CreateTaskOptions } from './lib/reusable-task';
import {
  NARROW_VIEWPORT_QUERY,
  clampSidebarWidth,
  defaultSidebarCollapsed,
  isMacPlatform,
  readStoredSidebarCollapsed,
  readStoredSidebarWidth,
  SIDEBAR_DEFAULT_WIDTH,
  sidebarAvailableWidth,
  writeStoredSidebarCollapsed,
  writeStoredSidebarWidth,
} from './lib/sidebar-preference';
import {
  readStoredTeamViewPreference,
  writeStoredTeamViewPreference,
} from './lib/team-view-preference';
import type { TeamViewPreference } from './lib/team-view-preference';
import {
  SETUP_REPLAY_EVENT,
  launchSetupFor,
  readSetupMark,
  setSetupShowing,
  writeSetupComplete,
} from './lib/setup-preference';
import type { LaunchSetup } from './lib/setup-preference';
import { SetupReplayDialog, SetupWizard } from './components/SetupWizard';
import { focusAfterFirstSetup, focusAfterSetupReplay } from './lib/setup-focus';
import { unlockSoundEffects } from './lib/ui-sound';

export default function App() {
  const sprintCoderAvailable = useAppStore((s) => s.sprintCoderAvailable);
  const initialized = useAppStore((s) => s.initialized);
  const init = useAppStore((s) => s.init);
  const tasks = useAppStore((s) => s.tasks);
  const selectedTaskId = useAppStore((s) => s.selectedTaskId);
  const createTask = useAppStore((s) => s.createTask);
  const selectTask = useAppStore((s) => s.selectTask);
  const teamViewOpen = useAppStore((s) => s.teamViewOpen);
  const toggleTeamView = useAppStore((s) => s.toggleTeamView);
  const leaderAgentId = useAppStore((s) => s.teamByTask[selectedTaskId ?? '']?.team.leaderAgentId);

  useEffect(() => {
    void init();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const unlock = () => {
      void unlockSoundEffects().then((unlocked) => {
        if (!unlocked) return;
        document.removeEventListener('pointerdown', unlock, { capture: true });
        document.removeEventListener('keydown', unlock, { capture: true });
      });
    };
    document.addEventListener('pointerdown', unlock, { capture: true });
    document.addEventListener('keydown', unlock, { capture: true });
    return () => {
      document.removeEventListener('pointerdown', unlock, { capture: true });
      document.removeEventListener('keydown', unlock, { capture: true });
    };
  }, []);

  // --- Chat <-> Leader morph orchestration (Phase 6 Slice 6.2, docs §4.6 / ADR-002) ---
  //
  // SurfaceLayer owns ONE persistent ChatSurface instance for the selected Task; this component
  // only decides which anchor (`surfaceMode`) that instance's host <div> currently lives inside.
  // `mainAnchorRef` sits in the normal Chat column, `leaderAnchorRef` sits inside TeamCanvas's
  // world (passed down as a prop so TeamCanvas doesn't need to know anything about the layer).
  //
  // Entering is store-driven: `teamViewOpen` flips immediately (existing behaviour), which mounts
  // TeamCanvas and — via the render-time sync below — flips `surfaceMode` to 'node' in the SAME
  // commit, so the anchor exists by the time SurfaceLayer's layout effect re-parents the host.
  // TeamCanvas's own seed-then-fly camera choreography (unchanged) then animates the *actual* live
  // surface into view.
  //
  // Exiting is deliberately NOT store-driven up front. `requestExitTeam` below plays the reverse
  // FLIP (camera fly back to the seed rect, then fade the canvas out) while `teamViewOpen` is
  // still true and TeamCanvas is still mounted, and only once the canvas is fully invisible does
  // it move the host back to the main anchor and — one frame later, so the move and the unmount
  // land in separate commits — flip `teamViewOpen` false. Moving the host and unmounting TeamCanvas
  // in the very same commit would risk the browser detaching the host (still parented under the
  // about-to-be-removed Leader anchor) before SurfaceLayer's own effect gets a chance to re-parent
  // it out from under that subtree.
  const mainAnchorRef = useRef<HTMLDivElement | null>(null);
  const leaderAnchorRef = useRef<HTMLDivElement | null>(null);
  const leaderRef = useRef<HTMLDivElement | null>(null);
  const teamCanvasHandleRef = useRef<TeamCanvasHandle | null>(null);
  const pendingCaptureRef = useRef<CapturedSurfaceState | null>(null);
  const exitTokenRef = useRef(0);
  const [surfaceMode, setSurfaceMode] = useState<'main' | 'node'>('main');
  const [exiting, setExiting] = useState(false);
  const [teamViewPreference, setTeamViewPreferenceState] = useState<TeamViewPreference>(
    readStoredTeamViewPreference,
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [focusProviderSettings, setFocusProviderSettings] = useState(false);
  const graphOpenRequest = useAppStore((s) => s.graphOpenRequest);
  const sideChatOpen = useAppStore((s) => s.sideChatOpen);
  const selectedTask = tasks.find((t) => t.id === selectedTaskId) ?? null;
  const teamCanvasActive = teamViewOpen && teamViewPreference === 'canvas' && selectedTask !== null;
  const showTeamCanvas = (teamCanvasActive || exiting) && selectedTask !== null;
  const sideAvailable = !!selectedTask && !selectedTask.archived && !showTeamCanvas;
  const sideShowing = sideChatOpen && sideAvailable;
  useEffect(() => window.sprintCoder?.sideChat?.subscribe(receiveSideChat), []);
  // The graph panel has no button. It opens when a graph is rendered for the selected Task (Main's
  // `graphsUpdated` push) or when the inline card in the transcript asks for it again, and closing
  // it only dismisses that request; switching Tasks leaves it behind with the graph it showed.
  const [dismissedGraphNonce, setDismissedGraphNonce] = useState(0);
  const graphOpen =
    graphOpenRequest !== null &&
    graphOpenRequest.taskId === selectedTaskId &&
    graphOpenRequest.nonce > dismissedGraphNonce;
  useEffect(() => {
    const api = window.sprintCoder?.graphs;
    if (api === undefined) return;
    return api.subscribe((view) => {
      const store = useAppStore.getState();
      store.noteGraphVersion(view);
      if (view.taskId === store.selectedTaskId) store.requestGraphOpen(view.taskId);
    });
  }, []);
  // Decided once, as soon as the Tasks are known (render-time, below), and kept for this run.
  const [launchSetup, setLaunchSetup] = useState<LaunchSetup | null>(null);
  const [setupReveal, setSetupReveal] = useState(false);
  const setupWasVisibleRef = useRef(false);
  const openSettings = useCallback(() => {
    setFocusProviderSettings(false);
    setSettingsOpen(true);
  }, []);
  const openProviderSettings = useCallback(() => {
    setFocusProviderSettings(true);
    setSettingsOpen(true);
  }, []);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  // "セットアップをもう一度" (Settings > 詳細): Settings closes and the Setup runs over the app in
  // its replay form. The workspace underneath stays mounted (and inert) so closing returns to it.
  const [setupReplayOpen, setSetupReplayOpen] = useState(false);
  const closeSetupReplay = useCallback(() => {
    setSetupReplayOpen(false);
    writeSetupComplete();
    // Back to the button that led here; if it is gone or hidden (inert), to the next sensible place.
    requestAnimationFrame(() => focusAfterSetupReplay());
  }, []);

  useEffect(() => {
    window.addEventListener(OPEN_PROVIDER_SETTINGS_EVENT, openProviderSettings);
    return () => window.removeEventListener(OPEN_PROVIDER_SETTINGS_EVENT, openProviderSettings);
  }, [openProviderSettings]);

  const selectTaskFromUi = useCallback(
    async (taskId: string): Promise<boolean> => {
      if (taskId === selectedTaskId) return true;
      await selectTask(taskId);
      return true;
    },
    [selectTask, selectedTaskId],
  );
  const createTaskFromUi = useCallback(
    async (projectId?: string, options?: CreateTaskOptions) => createTask(projectId, options),
    [createTask],
  );

  // --- Sidebar collapse (issue #12) ---
  //
  // The sidebar was a fixed 264px with no way to collapse it, so at the 760px minimum window size
  // it took ~35% of the shell, and at 200% zoom (effective viewport ~590px) the conversation column
  // was squeezed to 326px against a 341px intrinsic minimum — the Composer's send button spilled
  // 15px past the right edge, which is the measurable defect behind the two failing a11y-zoom
  // specs. Below the breakpoint the sidebar becomes an overlay instead of a flex sibling, so it
  // stops taking width from the conversation at all.
  const narrowViewport = useMediaQuery(NARROW_VIEWPORT_QUERY);
  const compactGraphViewport = useMediaQuery('(max-width: 1440px)');
  const sidebarOverlay =
    narrowViewport ||
    (sideShowing && (compactGraphViewport || teamViewOpen)) ||
    (graphOpen && !teamViewOpen && compactGraphViewport);
  const [sidebarCollapsed, setSidebarCollapsedState] = useState(() =>
    defaultSidebarCollapsed(sidebarOverlay, readStoredSidebarCollapsed()),
  );
  // Crossing the breakpoint re-derives the default rather than keeping whatever was showing:
  // entering narrow must collapse (an expanded overlay would cover the conversation), and leaving
  // it restores the stored preference. The user's stored choice is never written by this path.
  // A graph needs room beside the conversation. Reuse the history drawer while
  // both are open, restoring the user's stored sidebar preference when it closes.
  const wasNarrowRef = useRef(sidebarOverlay);
  useEffect(() => {
    if (wasNarrowRef.current === sidebarOverlay) return;
    wasNarrowRef.current = sidebarOverlay;
    setSidebarCollapsedState(defaultSidebarCollapsed(sidebarOverlay, readStoredSidebarCollapsed()));
  }, [sidebarOverlay]);

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsedState((collapsed) => {
      const next = !collapsed;
      // Only an explicit toggle persists. Recorded even at narrow widths so the choice survives
      // into the next wide-window session.
      writeStoredSidebarCollapsed(next);
      return next;
    });
  }, []);

  // --- Sidebar width ---
  //
  // The stored width is the user's intent; the painted width is that intent clamped to the window
  // so a narrower window never squeezes the conversation below its minimum. It is published as the
  // `--sidebar-width` custom property on the frame, which the sidebar, its overlay form and the
  // titlebar's two-tone background all read, so they move together while dragging.
  const [sidebarWidth, setSidebarWidth] = useState(
    () => readStoredSidebarWidth() ?? SIDEBAR_DEFAULT_WIDTH,
  );
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const commitSidebarWidth = useCallback((width: number) => {
    setSidebarWidth(width);
    writeStoredSidebarWidth(width);
  }, []);
  const resetSidebarWidth = useCallback(() => {
    commitSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
  }, [commitSidebarWidth]);

  // Focus restoration on full Team-mode exit (a11y fix, Phase 7 / NFR-A11Y-02): both exit paths
  // ("Chatに戻る" from the Canvas — after its reverse-FLIP tail — and from the List view) end by
  // unmounting whichever Team surface was showing. If focus was on that surface's own "戻る"
  // button (the common keyboard-only path), the browser drops it to `document.body` the instant
  // the button's DOM node is removed — there is nothing inside the plain Chat layout that already
  // owns re-focusing itself the way TeamCanvas/TeamListView's own mount-focus effects do for
  // *entering*. Watch `teamViewOpen`'s own true -> false edge (not `teamCanvasActive`/
  // `teamListActive`, which also flip on a same-mode Canvas<->List *switch* — already handled by
  // each view's own mount-focus effect) and, only if focus was actually lost to `<body>`, return
  // it to the "⬡ Team" button that (re)opens Team mode — a standard "restore focus to the control
  // that opened this" pattern.
  const teamViewOpenRef = useRef(teamViewOpen);
  useEffect(() => {
    if (teamViewOpenRef.current && !teamViewOpen && document.activeElement === document.body) {
      (
        document.querySelector<HTMLElement>('[data-testid="team-toggle"]') ??
        document.querySelector<HTMLElement>('[data-testid="composer-textarea"]')
      )?.focus({ preventScroll: true });
    }
    teamViewOpenRef.current = teamViewOpen;
  }, [teamViewOpen]);

  const setTeamViewPreference = useCallback((preference: TeamViewPreference) => {
    setTeamViewPreferenceState(preference);
    writeStoredTeamViewPreference(preference);
  }, []);

  const showWorkspaceNote = useAppStore(
    (state) => selectedTask === null && showUnassignedTaskWorkspaceNote(state),
  );
  // List mode (Slice 6.1 item 4) is a plain "chat layout + a team panel" — it never touches
  // `surfaceMode`/the Canvas FLIP, so only 'canvas' preference ever drives the morph below.
  // `!exiting` guards against a narrow edge case: the Canvas's own "List表示" toggle button is
  // reachable during the ~220ms fade tail of a Canvas exit, and flipping the preference there
  // must not make this component and TeamCanvas (still finishing its own exit) render at once.
  const teamListActive =
    teamViewOpen && teamViewPreference === 'list' && !exiting && selectedTask !== null;
  // A docked right panel takes its width before the conversation does, so the sidebar's limit is
  // measured against what is left. Overlay forms (narrow window, compact graph) take nothing.
  const sidebarRoom =
    sidebarAvailableWidth(viewportWidth, {
      graph: graphOpen && !sideShowing && selectedTask !== null && !teamViewOpen && !sidebarOverlay,
      teamList: teamListActive && !narrowViewport,
    }) - (sideShowing && !sidebarOverlay ? Math.min(viewportWidth * 0.32, 500) : 0);
  const paintedSidebarWidth = clampSidebarWidth(sidebarWidth, sidebarRoom);
  // Render-time sync (not an effect — react-hooks/set-state-in-effect convention, see
  // TaskHeader/GoalChip): keep `surfaceMode` following `teamCanvasActive`, except during
  // the tail of `requestExitTeam`, which explicitly forces 'main' one commit *before* the store
  // itself flips — `exiting` suppresses the resync during that narrow window so the override
  // sticks instead of being immediately flipped back to 'node'.
  if (teamCanvasActive && surfaceMode !== 'node' && !exiting) {
    setSurfaceMode('node');
  }
  if (!teamCanvasActive && surfaceMode !== 'main' && !exiting) {
    setSurfaceMode('main');
  }

  useEffect(() => {
    if (!sideAvailable) return;
    window.addEventListener('keydown', sideChatShortcut);
    return () => window.removeEventListener('keydown', sideChatShortcut);
  }, [sideAvailable]);
  // The live stage lies over the conversation inside `.main`; the conversation stays mounted under
  // it. The Team Canvas is a whole-window mode of its own, so the stage steps aside for it.
  const stageChoice = useStageChoice(selectedTaskId);
  const stageShowing =
    selectedTask !== null && stageChoice === 'open' && !teamCanvasActive && !exiting;
  // A stage that came up by itself leaves the input under it the focus it has, and with it every
  // key, until the person moves on (`useInputUnderStage`). Only then is the conversation shut off.
  const stageCovering = useStageOverInput(selectedTaskId) ? false : stageShowing;
  const toggleStage = useCallback(() => {
    if (selectedTaskId === null) return;
    if (stageShowing) dismissStage(selectedTaskId);
    else openStage(selectedTaskId);
  }, [selectedTaskId, stageShowing]);
  // The stage hides the conversation it covers from the keyboard too, so the focus follows: into
  // the stage when it opens, and back to something visible when it closes under the focus.
  const stageCoveringRef = useRef(stageCovering);
  useEffect(() => {
    const was = stageCoveringRef.current;
    stageCoveringRef.current = stageCovering;
    if (was === stageCovering) return;
    const active = document.activeElement;
    if (stageCovering) {
      if (active === document.body || active?.closest('.surface') != null)
        document.querySelector<HTMLElement>('.live-stage')?.focus({ preventScroll: true });
    } else if (active === document.body) {
      (
        document.querySelector<HTMLElement>('[data-testid="stage-toggle"]') ??
        document.querySelector<HTMLElement>('[data-testid="composer-textarea"]')
      )?.focus({ preventScroll: true });
    }
  }, [stageCovering]);
  // An example on the start screen opens a Task and puts its text in the input. Nothing is sent,
  // and text already waiting in that Task's input, or written while it opens, is left as it is.
  const startTaskFromExample = useCallback(
    async (text: string) => {
      const task = await createTask();
      if (task === null) return;
      await offerExampleDraft(task.id, text);
      // The person may have moved on while the Task opened: the focus stays where they are.
      if (useAppStore.getState().selectedTaskId !== task.id) return;
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>('[data-testid="composer-textarea"]')?.focus(),
      );
    },
    [createTask],
  );
  // The launch's Setup, decided the first time the Tasks are known (render-time sync, as above).
  if (launchSetup === null && initialized) {
    setLaunchSetup(
      launchSetupFor({
        initialized,
        taskCount: tasks.length,
        setupMark: readSetupMark(),
        // The store reports a failed read of the Tasks as "initialized, no Task, an error" (set
        // together). Read once, here, rather than subscribed to: only this decision uses it.
        tasksLoadFailed: tasks.length === 0 && useAppStore.getState().error !== null,
      }),
    );
  }
  // The first run's Setup holds the whole window until its "最初の Task を始める" makes a Task.
  const showSetupWizard = launchSetup === 'first-run' && tasks.length === 0;
  // The first commit that replaces the wizard already needs the reveal. The effect below keeps it
  // mounted for the rest of the transition after clearing the first-run launch state.
  const showSetupReveal = setupReveal || (launchSetup === 'first-run' && !showSetupWizard);
  // People who already have Tasks get the same Setup over the app, without the Workspace step.
  const launchReplayOpen = launchSetup === 'returning';
  // However it ends (×, Escape, "完了", or the browser closing the dialog), this Setup counts as
  // gone through: it is not shown at the next launch. Nothing else is written here — the Setup
  // itself stores only the steps changed and continued from.
  const closeLaunchReplay = useCallback(() => {
    // The dialog goes first: closing never waits on, or depends on, the mark being written.
    setLaunchSetup('none');
    writeSetupComplete();
    // Into the Task that was open before, as after the first run.
    requestAnimationFrame(() => focusAfterFirstSetup());
  }, []);

  useEffect(() => {
    if (showSetupWizard) {
      setupWasVisibleRef.current = true;
      return;
    }
    if (!setupWasVisibleRef.current) return;
    setupWasVisibleRef.current = false;
    // Done for this run too: removing every Task later does not bring the first run back.
    setLaunchSetup('none');
    setSetupReveal(true);
    // The Setup took the focus with it: it goes to the Composer, so the first Task can be written
    // at once. Tried on the next frame (the Composer only), and again once the reveal is over (then
    // with the fallbacks of setup-focus); either time only if the focus is still nowhere.
    const frame = requestAnimationFrame(() =>
      focusAfterFirstSetup(document, { composerOnly: true }),
    );
    const timer = window.setTimeout(() => {
      setSetupReveal(false);
      focusAfterFirstSetup();
    }, 1_250);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [showSetupWizard]);

  useEffect(() => {
    const onReplay = () => {
      setSettingsOpen(false);
      // During the first-run Setup (reachable through "接続を設定"), the Setup is already showing.
      if (!showSetupWizard && !launchReplayOpen) setSetupReplayOpen(true);
    };
    window.addEventListener(SETUP_REPLAY_EVENT, onReplay);
    return () => window.removeEventListener(SETUP_REPLAY_EVENT, onReplay);
  }, [launchReplayOpen, showSetupWizard]);

  // Settings offers "セットアップをもう一度" only while no Setup is on screen.
  useEffect(() => {
    setSetupShowing(showSetupWizard || setupReplayOpen || launchReplayOpen);
  }, [launchReplayOpen, setupReplayOpen, showSetupWizard]);
  useEffect(() => () => setSetupShowing(false), []);

  const requestEnterTeam = useCallback(() => {
    if (exiting) {
      // Defense-in-depth: the "⬡ Team" control is already unreachable while `exiting` is true
      // (`.app-shell.team-mode .task-header` stays `pointer-events:none` for the whole exit
      // sequence, see index.css), but cancel cleanly rather than leave a half-finished reverse
      // FLIP behind if this is ever reached programmatically (Slice 6.2 interruption requirement).
      exitTokenRef.current += 1; // invalidate the in-flight requestExitTeam sequence below
      pendingCaptureRef.current = null; // discard the snapshot captured for that cancelled exit
      teamCanvasHandleRef.current?.cancelCameraAnimation();
      setExiting(false);
      teamCanvasHandleRef.current?.resettle();
      return;
    }
    if (!selectedTask || teamViewOpen) return;
    void toggleTeamView(selectedTask.id);
  }, [exiting, selectedTask, teamViewOpen, toggleTeamView]);

  const requestExitTeam = useCallback(() => {
    if (!selectedTask || exiting) return;
    const token = (exitTokenRef.current += 1);
    // Capture scroll/focus synchronously, now — strictly before anything about this transition
    // touches the DOM. `setSurfaceMode('main')` below (which removes `.surface--node`, whose
    // fixed 720x620 box is the only thing keeping the Leader node's layout independent of its
    // *current* (soon to be wrong) flex-context-less parent) doesn't run for another ~780ms, and
    // capturing reactively at that point would already be reading a transiently corrupted
    // scrollTop — see SurfaceLayer's `pendingCaptureRef` doc comment for the full explanation.
    if (leaderRef.current) pendingCaptureRef.current = captureSurfaceState(leaderRef.current);
    setExiting(true);
    void (async () => {
      await teamCanvasHandleRef.current?.playExitAnimation();
      if (exitTokenRef.current !== token) return; // superseded by a mid-flight requestEnterTeam
      setSurfaceMode('main');
      // Let the anchor-swap commit paint before unmounting TeamCanvas — see the block comment
      // above for why these must not land in the same commit.
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (exitTokenRef.current !== token) return;
      setExiting(false);
      await toggleTeamView(selectedTask.id);
    })();
  }, [selectedTask, exiting, toggleTeamView]);

  // List mode's "← Chatに戻る" (TeamListView's onBack): no camera, no FLIP, so exiting is a plain
  // store toggle — unlike requestExitTeam above, which only applies to the Canvas choreography.
  const requestExitTeamList = useCallback(() => {
    if (!selectedTask) return;
    void toggleTeamView(selectedTask.id);
  }, [selectedTask, toggleTeamView]);

  const switchToListView = useCallback(
    () => setTeamViewPreference('list'),
    [setTeamViewPreference],
  );
  const switchToCanvasView = useCallback(
    () => setTeamViewPreference('canvas'),
    [setTeamViewPreference],
  );

  // ⌘B (Ctrl+B elsewhere) toggles the Task history, the shortcut VS Code, Cursor and T3 Code share.
  // Not Ctrl+B on macOS: that is "move back one character" in every text field there.
  const sidebarShortcutEnabled = !showSetupWizard && !teamCanvasActive && !exiting;
  useEffect(() => {
    if (!sidebarShortcutEnabled) return;
    const mac = isMacPlatform();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== 'b') return;
      if (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return;
      // Never while a modal dialog is open: several (project editor, archive confirmation) live
      // inside the sidebar, and collapsing it would hide a still-open modal and leave the window
      // blocked behind it. The shortcut belongs to the workspace, not to whatever is on top.
      if (document.querySelector(':modal') !== null) return;
      event.preventDefault();
      toggleSidebar();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [sidebarShortcutEnabled, toggleSidebar]);

  if (initialized && !sprintCoderAvailable) {
    return (
      <div className="app-shell app-shell--unavailable">
        <div className="unavailable-card" role="alert">
          <h1>Electron環境で起動してください</h1>
          <p>
            このUIはElectronアプリのRendererとして動作します。ブラウザから直接開いた場合、
            <code>window.sprintCoder</code>{' '}
            が公開されないため、タスクの読み込みやメッセージ送信はできません。
          </p>
        </div>
      </div>
    );
  }

  // Hidden chrome focusability (gate-review fix): the Canvas presentation (or its exit tail)
  // already makes the Sidebar/TaskHeader invisible and unclickable via `.team-mode` (opacity 0 +
  // pointer-events none, see index.css) — `inert` closes the remaining gap for keyboard/AT users,
  // who could otherwise still Tab into chrome that looks gone. List mode never sets this class, so
  // the sidebar/header stay fully interactive there.
  const chromeInert = teamCanvasActive || exiting;

  return (
    <TaskBoundaryProvider value={{ selectTask: selectTaskFromUi, createTask: createTaskFromUi }}>
      <div
        className="app-frame"
        // A Setup holds the whole window, title bar included, and its stage stays 黒 under every
        // theme; the chosen theme takes the window back as the Setup lets go of it.
        data-theme={showSetupWizard || setupReplayOpen || launchReplayOpen ? 'black' : undefined}
        style={{ '--sidebar-width': `${paintedSidebarWidth}px` } as CSSProperties}
      >
        <AppTitlebar />
        <div
          data-app-initialized={initialized}
          className={[
            'app-shell',
            chromeInert ? 'team-mode' : '',
            showSetupReveal ? 'setup-reveal' : '',
            sidebarCollapsed ? 'sidebar-collapsed' : '',
            sidebarOverlay ? 'sidebar-overlay' : '',
          ]
            .filter(Boolean)
            .join(' ')}
        >
          {!showSetupWizard && (
            <Sidebar
              inert={chromeInert || sidebarCollapsed}
              collapsed={sidebarCollapsed}
              onOpenSettings={openSettings}
            />
          )}
          {!showSetupWizard && !chromeInert && !sidebarCollapsed && !sidebarOverlay && (
            <SidebarResizer
              width={paintedSidebarWidth}
              availableWidth={sidebarRoom}
              onResize={setSidebarWidth}
              onResizeEnd={commitSidebarWidth}
              onReset={resetSidebarWidth}
            />
          )}
          {/* Tapping outside an overlaid sidebar closes it, the usual expectation for a panel that
          covers content. Only rendered in the overlay form, where the sidebar is not a layout
          sibling and so cannot be dismissed by simply looking away from it. */}
          {!showSetupWizard && sidebarOverlay && !sidebarCollapsed && (
            <button
              type="button"
              className="sidebar-scrim"
              data-testid="sidebar-scrim"
              aria-label="タスク履歴を閉じる"
              onClick={toggleSidebar}
            />
          )}
          <div
            className={`main ${showSetupWizard ? 'main--setup' : ''}${stageShowing ? ' main--stage' : ''}${stageShowing && !stageCovering ? ' main--stage-over-input' : ''}`}
          >
            {showSetupWizard ? (
              <SetupWizard onOpenSettings={openSettings} />
            ) : selectedTask ? (
              <>
                <TaskHeader
                  task={selectedTask}
                  onToggleTeam={requestEnterTeam}
                  inert={chromeInert}
                  onToggleSidebar={toggleSidebar}
                  sidebarCollapsed={sidebarCollapsed}
                  stageShowing={stageShowing}
                  onToggleStage={chromeInert ? undefined : toggleStage}
                />
                {!chromeInert && (
                  <LiveStageHost
                    key={selectedTask.id}
                    taskId={selectedTask.id}
                    showing={stageShowing}
                    onOpenTeam={requestEnterTeam}
                  />
                )}
                {/* SurfaceLayer portals the shared ChatSurface instance in here when `surfaceMode`
                is 'main' — this anchor only reserves the slot, see the morph orchestration
                above and SurfaceLayer.tsx. This is also where the Chat lives in List mode: List
                view (below) is only ever an additional panel alongside the normal Chat layout,
                never a replacement for it — see the `teamListActive` decision above. */}
                <div className="surface-anchor" ref={mainAnchorRef} inert={stageCovering} />
              </>
            ) : (
              <StageStart
                kind="workspace"
                lead="履歴からタスクを選ぶか、新しく始めてください。作業が始まると、進み具合を進行画面で追えます。"
                onPick={(text) => void startTaskFromExample(text)}
                actions={
                  <>
                    {/* No TaskHeader in this branch, so the sidebar toggle would be unreachable once
                    the sidebar is collapsed with no Task selected. */}
                    <button
                      type="button"
                      className="chip"
                      data-testid="empty-state-sidebar-toggle"
                      aria-expanded={!sidebarCollapsed}
                      onClick={toggleSidebar}
                    >
                      <List size={14} /> タスク履歴を{sidebarCollapsed ? '開く' : '閉じる'}
                    </button>
                    <button
                      type="button"
                      className="chip"
                      data-testid="empty-state-create-task-button"
                      aria-describedby={
                        showWorkspaceNote ? 'empty-state-new-task-workspace' : undefined
                      }
                      onClick={() => void createTaskFromUi()}
                    >
                      <Plus size={14} /> 新しいタスクを作成
                    </button>
                  </>
                }
              >
                {showWorkspaceNote && (
                  <p id="empty-state-new-task-workspace">
                    新しく作るタスクには作業フォルダーがありません。
                  </p>
                )}
              </StageStart>
            )}
          </div>
          {showTeamCanvas && selectedTask && (
            <TeamCanvas
              key={selectedTask.id}
              ref={teamCanvasHandleRef}
              task={selectedTask}
              leaderRef={leaderRef}
              leaderAnchorRef={leaderAnchorRef}
              onRequestExit={requestExitTeam}
              onSwitchToListView={switchToListView}
            />
          )}
          {sideAvailable && selectedTask && (
            <TimelineSelection key={'quote-' + selectedTask.id} taskId={selectedTask.id} />
          )}
          {graphOpen && selectedTask && !teamViewOpen ? (
            <GraphPanel
              key={selectedTask.id}
              taskId={selectedTask.id}
              onClose={() => {
                if (graphOpenRequest !== null) setDismissedGraphNonce(graphOpenRequest.nonce);
                requestAnimationFrame(() =>
                  document.querySelector<HTMLElement>('[data-testid="composer-textarea"]')?.focus(),
                );
              }}
            />
          ) : null}
          {teamListActive && selectedTask && (
            <TeamListView
              task={selectedTask}
              onBack={requestExitTeamList}
              onSwitchToCanvasView={switchToCanvasView}
            />
          )}
          {sideShowing && selectedTask && (
            <SideChatPanel key={'side-' + selectedTask.id} taskId={selectedTask.id} />
          )}
          {/* Outside `.main` and every Team surface: <dialog showModal> renders in the browser's top
          layer, so it is never clipped by `.team-canvas`'s `overflow: clip`, and it stays mounted
          across the Chat<->Team morph. */}
          {launchReplayOpen ? (
            <SetupReplayDialog onClose={closeLaunchReplay} onOpenSettings={openSettings} />
          ) : (
            setupReplayOpen && (
              <SetupReplayDialog onClose={closeSetupReplay} onOpenSettings={openSettings} />
            )
          )}
          <SettingsDialog
            open={settingsOpen}
            onClose={closeSettings}
            focusProviders={focusProviderSettings}
          />
          {selectedTask && (
            <SurfaceLayer
              task={selectedTask}
              mode={surfaceMode}
              mainAnchorRef={mainAnchorRef}
              leaderAnchorRef={leaderAnchorRef}
              surfaceRef={leaderRef}
              surfaceId={
                surfaceMode === 'node' && leaderAgentId ? `team-agent-${leaderAgentId}` : undefined
              }
              pendingCaptureRef={pendingCaptureRef}
            />
          )}
        </div>
        {showSetupReveal && (
          <div className="setup-reveal-veil" data-theme="black" aria-hidden="true" />
        )}
      </div>
    </TaskBoundaryProvider>
  );
}
