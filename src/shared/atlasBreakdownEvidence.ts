import { atlasPlayerIdFromUrl } from "./atlasSeatTracker.js";
import { readAtlasActionClock, readAtlasClockTotals, type AtlasClockReading } from "./atlasActionClock.js";

export type AtlasWireRecord = Record<string, unknown>;

export interface AtlasEvidenceLog {
  /** Native Atlas log ID, also present at the end of the Game log entry ID. */
  id: string;
  at: number;
  text: string;
  turn?: number;
  actorId?: string;
  actionKind?: string;
}

export interface AtlasEvidenceFrame {
  /** Wall-clock milliseconds and the capture message sequence, not the playback clock. */
  at: number;
  seq: number;
  sequence?: number;
  turn?: number;
  activePlayerId?: string;
  phase?: string;
  actionType: string;
  actorId?: string;
  snapshot?: AtlasWireRecord;
  operations: AtlasWireRecord[];
  /** Only the first observation of each surviving native log entry. */
  logs: AtlasEvidenceLog[];
  gap: boolean;
  undone: boolean;
  reversesSeqs: number[];
  actionClock?: AtlasClockReading;
  /** A newer clock reading on the same board revision, without replaying board actions. */
  repeatedClock?: {reading: AtlasClockReading; seq: number};
  /** One final native revision observed on the same turn, with no dropped packet in between. */
  sameTurnTerminalClock?: boolean;
}

export interface AtlasEvidenceGame {
  gameNumber: number;
  gameInstanceId: string;
  players: { id: string; name: string }[];
  viewerPlayerId?: string;
  perspectiveRestricted: boolean;
  frames: AtlasEvidenceFrame[];
  partial: boolean;
  ended: boolean;
  completedClock?: {totals: Record<string,number>; seq?: number; durationMs?: number};
  beforePlayMs?: number;
  terminalDurationMs?: number;
  clockTailMissing?: boolean;
}

const MAX_MESSAGES = 12_000;
const MAX_OPERATIONS = 100_000;
const PATCH_TYPES = new Set(["authoritative_patch_commit", "patch_commit", "state_patch"]);
const SNAPSHOT_TYPES = new Set(["authoritative_snapshot", "snapshot"]);

function record(value: unknown): AtlasWireRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as AtlasWireRecord : undefined;
}

function rows(value: unknown): AtlasWireRecord[] {
  return Array.isArray(value) ? value.filter((item): item is AtlasWireRecord => Boolean(record(item))) : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function natural(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function epoch(value: unknown): number {
  return natural(value) ?? (typeof value === "string" ? Date.parse(value) || 0 : 0);
}

function packet(message: AtlasWireRecord): AtlasWireRecord | undefined {
  const decoded = record(message.parsed) ?? record(message.data);
  if (decoded) return decoded;
  if (typeof message.raw !== "string" || message.raw.length > 1_500_000) return;
  try { return record(JSON.parse(message.raw)); } catch { return; }
}

function playerId(player: AtlasWireRecord | undefined): string {
  return text(player?.id) || text(player?.playerId);
}

type LogOrigin = {frame: AtlasEvidenceFrame; log: AtlasEvidenceLog; active: boolean};
type Reader = {
  game: AtlasEvidenceGame;
  players: Map<string, string>;
  viewers: Set<string>;
  logs: Map<string, LogOrigin>;
  lastSequence?: number;
  lastSnapshotSequence?: number;
  phase?: string;
  turn?: number;
  activePlayerId?: string;
  pendingGap: boolean;
  haveSnapshot: boolean;
  seriesId?: string;
  roomCreatedAt?: number;
  playStartedAt?: number;
  playEndedAt?: number;
};

function addViewer(state: Reader, id: string, role: string) {
  // A spectator's own nickname or the first seat cannot confer access to a hand.
  if (role && role !== "player" && role !== "participant") state.game.perspectiveRestricted = true;
  if (id) state.viewers.add(id);
}

function registerPlayers(state: Reader, value: unknown) {
  for (const player of rows(value)) {
    const id = playerId(player);
    if (id) state.players.set(id, text(player.name) || state.players.get(id) || "");
  }
}

function addLogs(state: Reader, frame: AtlasEvidenceFrame, value: unknown) {
  for (const [i, entry] of rows(value).entries()) {
    const line = text(entry.text) || text(entry.message);
    if (!line) continue;
    const id = text(entry.id) || `anonymous:${frame.seq}:${i}`;
    const previous = state.logs.get(id);
    if (previous) {
      // A forward/restoration can make an earlier action count again.
      previous.active = true;
      continue;
    }
    const log: AtlasEvidenceLog = {
      id, at: epoch(entry.at) || frame.at, text: line.slice(0, 8000),
      turn: natural(entry.turnNumber) || undefined, actorId: text(entry.authorPlayerId) || undefined,
      actionKind: text(entry.actionKind) || undefined,
    };
    frame.logs.push(log);
    state.logs.set(id, {frame, log, active: true});
  }
}

function updateContext(state: Reader, fields: AtlasWireRecord) {
  if ("turnNumber" in fields) state.turn = natural(fields.turnNumber) || undefined;
  if ("activeTurnPlayerId" in fields) state.activePlayerId = text(fields.activeTurnPlayerId) || undefined;
  if ("phase" in fields) state.phase = text(fields.phase) || undefined;
}

function consumeFrame(state: Reader, body: AtlasWireRecord, snapshot: AtlasWireRecord | undefined,
  operations: AtlasWireRecord[], frame: AtlasEvidenceFrame) {
  const sequence = frame.sequence;
  const base = natural(body.baseSequence);
  if (snapshot && (state.lastSequence === undefined || (sequence !== undefined && sequence >= state.lastSequence))) {
    const started = natural(snapshot.gameHistoryStartedAt);
    const ended = natural(snapshot.gameHistoryEndedAt);
    if (started) state.playStartedAt = started;
    if (ended && frame.actionClock?.final) state.playEndedAt = ended;
  }
  if (sequence !== undefined && state.lastSequence !== undefined) {
    // A repeated patch must not move a card, pay, or cast a spell for a second time.
    if (snapshot && sequence === state.lastSequence && sequence === state.lastSnapshotSequence && frame.actionClock) {
      const original = state.game.frames.at(-1);
      const previous = original?.repeatedClock?.reading;
      const next = frame.actionClock;
      if (original?.snapshot && !previous?.final && (!previous || next.final ||
          Object.entries(previous.totals).every(([id, ms]) => next.totals[id] >= ms))) {
        original.repeatedClock = {reading: next, seq: frame.seq};
      }
    }
    if (sequence < state.lastSequence || (sequence === state.lastSequence &&
      (!snapshot || state.lastSnapshotSequence === sequence))) return;
    if (!snapshot && (base === undefined ? sequence !== state.lastSequence + 1 : base !== state.lastSequence)) frame.gap = true;
    if (snapshot && sequence > state.lastSequence) {
      if (!frame.gap && sequence === state.lastSequence + 1 && frame.actionClock?.final &&
          state.turn && snapshot.turnNumber === state.turn && state.activePlayerId &&
          snapshot.activeTurnPlayerId === state.activePlayerId) frame.sameTurnTerminalClock = true;
      frame.gap = true;
    }
  } else if (!state.haveSnapshot && (!snapshot || (sequence ?? 0) > 0)) {
    frame.gap = true;
  }

  if (frame.gap || snapshot) {
    state.phase = undefined;
    state.turn = undefined;
    state.activePlayerId = undefined;
  }
  state.pendingGap = false;
  if (sequence !== undefined) state.lastSequence = sequence;
  if (snapshot) {
    state.haveSnapshot = true;
    state.lastSnapshotSequence = sequence;
    updateContext(state, snapshot);
    registerPlayers(state, snapshot.players);
    const nativeLog = body.gameplayLog ?? snapshot.gameplayLog;
    // A smaller nonempty rolling log can drop old entries legitimately.
    if (Array.isArray(nativeLog) && !nativeLog.length) {
      for (const origin of state.logs.values()) origin.active = false;
    }
    addLogs(state, frame, nativeLog);
  }
  const redo = /forward|undo_last_rewind|redo/i.test(frame.actionType);
  const undo = /rewind|undo/i.test(frame.actionType) && !redo;
  const reversed = new Set<number>();
  for (const op of operations) {
    if (op.op === "set_room_fields") updateContext(state, record(op.fields) ?? {});
    if (op.op === "log_remove" && Array.isArray(op.entryIds) && (undo || redo || !frame.actionType)) {
      for (const id of op.entryIds) {
        const origin = state.logs.get(text(id));
        if (origin?.active) {
          origin.active = false;
          reversed.add(origin.frame.seq);
        }
      }
    }
    if (op.op === "log_insert") addLogs(state, frame, op.entries);
  }
  frame.reversesSeqs = [...reversed];
  if (undo && !reversed.size) frame.gap = true;
  frame.turn = state.turn;
  frame.activePlayerId = state.activePlayerId;
  frame.phase = state.phase;
  if (!frame.actorId && !snapshot) {
    const actors = new Set(frame.logs.map(log => log.actorId).filter(Boolean));
    if (actors.size === 1) frame.actorId = [...actors][0];
  }
  if (frame.gap) state.game.partial = true;
  state.game.frames.push(frame);
}

/** Read retained Atlas packets after a game, without retaining sockets, credentials or outgoing intents. */
export function readAtlasBreakdownEvidence(payload: unknown): AtlasEvidenceGame[] {
  const root = record(payload);
  if (!root) return [];
  const capture = record(root.capture);
  const checkpoint = record(root.rawCheckpoint) ?? record(capture?.rawCheckpoint);
  const source = root.messages ?? checkpoint?.retainedMessages;
  if (!Array.isArray(source)) return [];
  let limited = source.length > MAX_MESSAGES || Boolean(root.capped || capture?.capped || natural(record(capture?.loss)?.droppedFrames));
  const marked = rows(record(capture?.lifecycle)?.games);
  const finished = new Set(rows(record(capture?.match)?.games)
    .filter(row => ["win", "loss", "draw"].includes(text(row.result))).map(row => natural(row.gameNumber)));
  const sockets = new Map(rows(root.sockets).map(row => [text(row.socketId), text(row.url)]));
  const viewers = new Map<string, {id:string; role:string}>();
  const intents = new Map<string, string>();
  const states: Reader[] = [];
  const messages = source.slice(0, MAX_MESSAGES).map((value, index) => {
    const message = record(value);
    return { message, seq: natural(message?.seq) ?? index };
  }).sort((a,b) => a.seq - b.seq);
  let current: Reader | undefined;
  let remaining = MAX_OPERATIONS;
  for (const {message, seq} of messages) {
    if (!message) continue;
    if (message.drop === true) {
      const dropped = text(message.type);
      if (current && (PATCH_TYPES.has(dropped) || SNAPSHOT_TYPES.has(dropped))) current.pendingGap = true;
      continue;
    }
    const parsed = packet(message);
    if (!parsed) {
      if (current && (PATCH_TYPES.has(text(message.type)) || SNAPSHOT_TYPES.has(text(message.type)))) current.pendingGap = true;
      continue;
    }
    const body = record(parsed.payload) ?? parsed;
    const type = text(parsed.type) || text(message.type);
    const instance = text(body.gameInstanceId) || text(parsed.gameInstanceId);
    const socket = text(message.socketId);
    const key = instance || socket;
    const actionId = text(body.clientActionId);
    if (/^(?:out|outgoing|send|sent)$/i.test(text(message.dir))) {
      if (key && (type === "join_game" || type === "resume_game")) {
        viewers.set(key, {id:text(body.playerId), role:text(body.viewerRole)});
      }
      if (type === "action_intent" && key && actionId && text(body.actorPlayerId)) intents.set(key + ":" + actionId, text(body.actorPlayerId));
      continue;
    }
    const shell = type === "room_shell_sync" ? record(body.sessionDoc) : undefined;
    const snapshot = SNAPSHOT_TYPES.has(type) ? record(body.snapshot) : undefined;
    if (!shell && !snapshot && !PATCH_TYPES.has(type)) continue;
    const marker = marked.find(row => {
      const range = record(row.source);
      return seq >= (natural(range?.fromSeq) ?? Infinity) && seq <= (natural(range?.toSeq) ?? -Infinity);
    });
    const gameNumber = natural(marker?.gameNumber) || natural(shell?.gameNumber) || natural(snapshot?.gameNumber) || natural(body.gameNumber);
    const room = instance || text(snapshot?.roomCode) || text(shell?.roomCode);
    let state = room || gameNumber ? [...states].reverse().find(candidate =>
      (!room || !candidate.game.gameInstanceId || candidate.game.gameInstanceId === room) &&
      (!gameNumber || candidate.game.gameNumber === gameNumber)) : current;
    if (!state) {
      state = {
        game: {gameNumber: gameNumber || (states.at(-1)?.game.gameNumber ?? 0) + 1, gameInstanceId:room,
          frames:[], players:[], partial:false, ended:false, perspectiveRestricted:false},
        players:new Map(), viewers:new Set(), logs:new Map(), pendingGap:false, haveSnapshot:false,
      };
      states.push(state);
    }
    if (state === states.at(-1)) current = state;
    if (!state.game.gameInstanceId && room) state.game.gameInstanceId = room;
    if (shell) {
      const viewer = record(shell.viewer);
      const self = playerId(record(shell.selfPlayer));
      if (viewer) addViewer(state, text(viewer.playerId), text(viewer.role));
      if (self) addViewer(state, self, "");
      registerPlayers(state, shell.publicPlayers);
      const shellNumber = natural(shell.gameNumber);
      const created = natural(shell.createdAt);
      if (created && shellNumber === state.game.gameNumber) state.roomCreatedAt = created;
      const series = text(shell.seriesId);
      if (series && shellNumber === state.game.gameNumber) state.seriesId = series;
      for (const completed of rows(shell.bo3CompletedGames).slice(0,3)) {
        const number = natural(completed.gameNumber);
        if (!number || !shellNumber || number > shellNumber || shellNumber !== state.game.gameNumber) continue;
        const matches = number === shellNumber ? [state] : series
          ? states.filter(earlier => earlier.seriesId === series && earlier.game.gameNumber === number) : [];
        if (matches.length !== 1) continue;
        matches[0].game.ended = true;
        const totals = readAtlasClockTotals(completed.actionClockMsByPlayerId);
        if (totals && !matches[0].game.completedClock) {
          matches[0].game.completedClock = {totals, seq: number === shellNumber ? seq : undefined,
            durationMs: natural(completed.durationMs)};
        }
      }
      continue;
    }
    const join = viewers.get(key);
    if (join) addViewer(state, join.id, join.role);
    const socketUrl = sockets.get(socket);
    if (socketUrl && /\/parties\/match\//i.test(socketUrl)) addViewer(state, atlasPlayerIdFromUrl(socketUrl), "");
    const patch = record(body.patch);
    const ops = [...rows(patch?.operations ?? patch?.ops), ...rows(body.operations ?? body.ops)];
    remaining -= ops.length;
    if (remaining < 0) { limited = true; break; }
    const frame: AtlasEvidenceFrame = {
      seq, at:epoch(message.ts ?? body.at), sequence:natural(body.sequence), actionType:text(record(body.action)?.type),
      actorId:text(body.actorPlayerId) || (actionId && intents.get(key + ":" + actionId)) || undefined,
      snapshot, operations:ops, logs:[], gap:state.pendingGap, undone:false, reversesSeqs:[],
    };
    if (body.actionClock || parsed.actionClock) {
      const outcome = record(snapshot?.gameOutcome);
      const ended = natural(snapshot?.gameHistoryEndedAt);
      const winners = outcome?.winnerPlayerIds;
      const endedHere = ended && Array.isArray(winners) && winners.length === 1 &&
        rows(snapshot?.players).some(player => playerId(player) === winners[0]) &&
        (outcome?.reason === "concession" || (outcome?.reason === "score" && rows(snapshot?.players).some(player => epoch(player.leftAt))));
      frame.actionClock = readAtlasActionClock(body.actionClock ?? parsed.actionClock,
        state.game.gameInstanceId + ":" + state.game.gameNumber, endedHere ? ended : undefined);
    }
    consumeFrame(state, body, snapshot, ops, frame);
  }
  const recorded = states.filter(state => state.game.frames.length);
  // The saved match summary has game numbers but no room identity.
  for (const number of finished) {
    const candidates = recorded.filter(state => state.game.gameNumber === number);
    if (candidates.length === 1) candidates[0].game.ended = true;
  }
  return recorded.map(state => {
    const game = state.game;
    if (state.roomCreatedAt && state.playStartedAt && state.playStartedAt >= state.roomCreatedAt) {
      game.beforePlayMs = state.playStartedAt - state.roomCreatedAt;
      if (state.playEndedAt && state.playEndedAt >= state.playStartedAt) game.terminalDurationMs = state.playEndedAt - state.roomCreatedAt;
    }
    game.players = [...state.players].map(([id, name]) => ({id,name}));
    game.perspectiveRestricted ||= state.viewers.size > 1;
    const id = [...state.viewers][0];
    if (!game.perspectiveRestricted && id && state.players.has(id)) game.viewerPlayerId = id;
    game.partial ||= limited || !state.haveSnapshot || state.pendingGap;
    if (state.pendingGap || limited) game.clockTailMissing = true;
    game.ended ||= /^(?:game_end|finished|completed)$/.test(state.phase ?? "");
    for (const frame of game.frames) {
      const surviving = frame.logs.filter(log => state.logs.get(log.id)?.active);
      frame.undone = !frame.snapshot && frame.logs.length > 0 && !surviving.length;
      frame.logs = surviving;
    }
    return game;
  });
}

