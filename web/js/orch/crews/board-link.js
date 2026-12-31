// What a board task has to do with missions.
import * as data from './data.js';
import { isOpenMission } from './model.js';

export function missionOf(task) {
  const mission = task?.mission && data.missions.get(task.mission);
  return mission || null;
}
export function canGoToCrew(task) {
  if (!task || task.assignee || task.status === 'done' || task.status === 'review') return false;
  return !isOpenMission(missionOf(task));
}
