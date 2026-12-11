/**
 * Custom React Hook connecting components to the central Timer Manager Service.
 */

import { useState, useEffect } from 'react';
import { TimerItem, TimerList, TimerSnapshot, TimerRunLogEntry } from '../types';
import { timerManagerService } from '../services/timerManager';
import {
  ListTemplate,
  ListTemplateCategory,
  TemplateLoadMode,
} from '../services/listTemplatesService';

export function useTimerManager() {
  const [snapshot, setSnapshot] = useState<TimerSnapshot>(timerManagerService.getSnapshot());
  const [timers, setTimers] = useState<TimerItem[]>(timerManagerService.getActiveListTimers());
  const [lists, setLists] = useState<TimerList[]>(timerManagerService.getAllLists());
  const [runLogs, setRunLogs] = useState<TimerRunLogEntry[]>(timerManagerService.getRunLogs());
  const [isReady, setIsReady] = useState(false);

  useEffect(() => {
    let isMounted = true;

    let lastListsSig = '';
    let lastRunLogsSig = '';

    const computeListsSig = (items: TimerList[]) =>
      items.map((l) => `${l.id}:${l.name}:${l.color || ''}:${l.timerIds.length}`).join('|');
    const computeLogsSig = (logs: TimerRunLogEntry[]) => {
      const top = logs[0];
      return `${logs.length}:${top ? `${top.id}:${top.status}:${top.elapsedSeconds}` : ''}`;
    };

    timerManagerService.initialize().then(() => {
      if (isMounted) {
        setIsReady(true);
        const initLists = timerManagerService.getAllLists();
        const initLogs = timerManagerService.getRunLogs();
        lastListsSig = computeListsSig(initLists);
        lastRunLogsSig = computeLogsSig(initLogs);
        setLists(initLists);
        setRunLogs([...initLogs]);
      }
    });

    const unsubscribe = timerManagerService.subscribe((newSnapshot, newTimers) => {
      if (isMounted) {
        setSnapshot(newSnapshot);
        setTimers([...newTimers]);

        const nextLists = timerManagerService.getAllLists();
        const nextListsSig = computeListsSig(nextLists);
        if (nextListsSig !== lastListsSig) {
          lastListsSig = nextListsSig;
          setLists(nextLists);
        }

        const nextLogs = timerManagerService.getRunLogs();
        const nextLogsSig = computeLogsSig(nextLogs);
        if (nextLogsSig !== lastRunLogsSig) {
          lastRunLogsSig = nextLogsSig;
          setRunLogs([...nextLogs]);
        }
      }
    });

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, []);

  return {
    isReady,
    snapshot,
    timers,
    lists,
    runLogs,
    activeTimer: timerManagerService.getActiveTimer(),
    cuedTimer: timerManagerService.getCuedTimer(),
    nextTimer: timerManagerService.getNextTimer(),
    // Actions
    start: (id?: string) => timerManagerService.start(id),
    pause: (id?: string) => timerManagerService.pause(id),
    resume: (id?: string) => timerManagerService.resume(id),
    togglePlayPause: (id?: string) => timerManagerService.togglePlayPause(id),
    stop: (id?: string) => timerManagerService.stop(id),
    restart: (id?: string) => timerManagerService.restart(id),
    cue: (id: string) => timerManagerService.cue(id),
    cueNext: () => timerManagerService.cueNext(),
    cuePrev: () => timerManagerService.cuePrev(),
    moveNextCue: () => timerManagerService.moveNextCue(),
    movePrevCue: () => timerManagerService.movePrevCue(),
    skipEvent: () => timerManagerService.skipEvent(),
    moveToPrevEvent: () => timerManagerService.moveToPrevEvent(),
    adjustDuration: (deltaSec: number, id?: string) => timerManagerService.adjustDuration(deltaSec, id),
    setTimerDuration: (id: string, newSec: number) => timerManagerService.setTimerDuration(id, newSec),
    getAdjustmentIncrement: () => timerManagerService.getAdjustmentIncrement(),
    setAdjustmentIncrement: (sec: number) => timerManagerService.setAdjustmentIncrement(sec),
    setSpeed: (speedPercent: number, id?: string) => timerManagerService.setSpeed(speedPercent, id),
    setAutoAdvance: (enabled: boolean) => timerManagerService.setAutoAdvance(enabled),
    isAutoAdvanceEnabled: () => timerManagerService.isAutoAdvanceEnabled(),
    recordLap: (id?: string) => timerManagerService.recordLap(id),
    resetLaps: (id?: string) => timerManagerService.resetLaps(id),
    addTimer: (timer: Partial<TimerItem>) => timerManagerService.addTimer(timer),
    updateTimer: (id: string, updates: Partial<TimerItem>) => timerManagerService.updateTimer(id, updates),
    deleteTimer: (id: string) => timerManagerService.deleteTimer(id),
    duplicateTimer: (id: string) => timerManagerService.duplicateTimer(id),
    reorderTimers: (src: number, dest: number) => timerManagerService.reorderTimers(src, dest),
    renameTimer: (id: string, newName: string) => timerManagerService.renameTimer(id, newName),
    setTimerColor: (id: string, colorTag?: string) => timerManagerService.setTimerColor(id, colorTag),
    copyTimerToList: (timerId: string, targetListId: string) =>
      timerManagerService.copyTimerToList(timerId, targetListId),
    switchList: (listId: string) => timerManagerService.switchList(listId),
    addList: (name?: string, description?: string) => timerManagerService.addList(name, description),
    renameList: (listId: string, newName: string) => timerManagerService.renameList(listId, newName),
    setListColor: (listId: string, color?: string) => timerManagerService.setListColor(listId, color),
    copyListCuesToList: (sourceListId: string, targetListId: string, mode?: 'append' | 'replace') =>
      timerManagerService.copyListCuesToList(sourceListId, targetListId, mode),
    getListTimers: (listId: string) => timerManagerService.getListTimers(listId),
    saveListAsTemplate: (
      listId: string,
      options?: { name?: string; description?: string; category?: ListTemplateCategory }
    ) => timerManagerService.saveListAsTemplate(listId, options),
    loadTemplate: (template: ListTemplate, mode?: TemplateLoadMode) =>
      timerManagerService.loadTemplate(template, mode),
    importGeneratedRundown: (
      cues: Parameters<typeof timerManagerService.importGeneratedRundown>[0],
      options: Parameters<typeof timerManagerService.importGeneratedRundown>[1]
    ) => timerManagerService.importGeneratedRundown(cues, options),
    applyScheduleAdjustments: (
      adjustments: Parameters<typeof timerManagerService.applyScheduleAdjustments>[0]
    ) => timerManagerService.applyScheduleAdjustments(adjustments),
    deleteList: (listId: string) => timerManagerService.deleteList(listId),
    duplicateList: (listId: string) => timerManagerService.duplicateList(listId),
    reorderLists: (src: number, dest: number) => timerManagerService.reorderLists(src, dest),
    moveList: (listId: string, direction: 'left' | 'right') => timerManagerService.moveList(listId, direction),
    exportList: (listId: string) => timerManagerService.exportList(listId),
    downloadListJson: (listId: string) => timerManagerService.downloadListJson(listId),
    downloadListCsv: (listId?: string) => timerManagerService.downloadListCsv(listId),
    importCsv: (csvText: string, listId?: string) => timerManagerService.importCsv(csvText, listId),
    exportAllLists: () => timerManagerService.exportAllLists(),
    downloadAllListsBackup: () => timerManagerService.downloadAllListsBackup(),
    importList: (data: string | object, mode?: 'add' | 'replace') => timerManagerService.importList(data, mode),
    getRunningTimerCount: (listId: string) => timerManagerService.getRunningTimerCount(listId),
    getAllRunningTimers: () => timerManagerService.getAllRunningTimers(),
    runMultiListIndependenceTest: () => timerManagerService.runMultiListIndependenceTest(),
    resetCompletedTimers: () => timerManagerService.resetCompletedTimers(),
    copyTimer: (id?: string) => timerManagerService.copySelectedTimer(id),
    cutTimer: (id?: string) => timerManagerService.cutSelectedTimer(id),
    pasteTimer: (targetListId?: string) => timerManagerService.pasteTimer(targetListId),
    deleteSelectedTimer: (id?: string) => timerManagerService.deleteSelectedTimer(id),
    hasClipboard: () => timerManagerService.hasClipboardTimer(),
    undo: () => timerManagerService.undo(),
    redo: () => timerManagerService.redo(),
    canUndo: timerManagerService.canUndo(),
    canRedo: timerManagerService.canRedo(),
    undoLabel: timerManagerService.getUndoLabel(),
    redoLabel: timerManagerService.getRedoLabel(),
    deleteRunLog: (logId: string) => timerManagerService.deleteRunLog(logId),
    clearRunLogs: () => timerManagerService.clearRunLogs(),
    exportRunLogsCsv: () => timerManagerService.exportRunLogsCsv(),
  };
}

