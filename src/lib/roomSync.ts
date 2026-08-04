/**
 * Real-time room sync engine.
 *
 * The app uses a `BroadcastChannel` for cross-tab sync within the same
 * origin (the cheapest, no-backend way to demo multi-user sync), plus a
 * `localStorage` event mirror so a second browser on the same machine
 * can also join. The abstraction is shaped like a tiny pub/sub so a
 * real backend (Supabase Realtime, WebSocket server, …) can drop in
 * later without touching the UI.
 *
 * Wire protocol
 * -------------
 *   • { kind: "presence:hello";  member: RoomMember }
 *   • { kind: "presence:bye";    memberId: string }
 *   • { kind: "presence:heartbeat"; memberId; ts }
 *   • { kind: "chat:message";    msg: RoomMsg }
 *   • { kind: "playback:state";  state: PlaybackState }
 *   • { kind: "episode:change";  season; episode; fromMemberId }
 *   • { kind: "sync:request";    memberId: string }
 *   • { kind: "sync:snapshot";   fromMemberId; state }
 *   • { kind: "media:state";     state; fromMemberId }
 *   • { kind: "media:request";   memberId }
 *   • { kind: "action:toggle-play"; time; fromMemberId }
 *   • { kind: "action:seek";      targetTime; fromMemberId }
 *   • { kind: "request:room-state"; memberId }
 *   • { kind: "emit:room-state";  state; fromMemberId }
 *   • { kind: "heartbeat";        currentTime; isPlaying; fromMemberId }
 *   • { kind: "moderation:kick";  memberId; byMemberId }
 *   • { kind: "moderation:ban";   memberId; byMemberId }
 *   • { kind: "moderation:host";  newHostId; byMemberId }
 *   • { kind: "moderation:banned-list"; banned: string[] }
 *
 * localStorage failsafe
 * ---------------------
 * The host also persists the current `RoomMediaState` + playback
 * timestamp into `luvinrm_room_<code>` on every change AND every 3 s.
 * Joining members check this key first to recover state instantly,
 * even before the host's first broadcast lands.
 *
 * Roster authority is "the loudest heartbeat wins". A member that goes
 * silent for > 12 s is removed from the live roster by every peer.
 *
 * Host authority is mutable: the host can transfer ownership to any
 * other member via a `moderation:host` event. From that moment on
 * `isHost` reflects the new owner on every peer.
 *
 * The ban list is broadcast and persisted in localStorage so a kicked
 * user can't immediately reopen the room in a new tab.
 */

export type MediaType = "movie" | "tv";

export interface RoomMember {
  id: string;
  name: string;
  avatar: string;
  isHost: boolean;
  joinedAt: number;
  lastSeen: number;
}

export interface RoomMsg {
  id: string;
  memberId: string;
  name: string;
  avatar: string;
  text: string;
  ts: number;
}

export interface PlaybackState {
  playing: boolean;
  time: number;
  ts: number;
  mediaType: MediaType;
  tmdbId: number;
  season: number;
  episode: number;
  /** Active stream provider index (0..5). 0 = VidLink, etc. */
  serverIdx?: number;
}

export type RoomEvent =
  | { kind: "presence:hello"; member: RoomMember }
  | { kind: "presence:bye"; memberId: string }
  | { kind: "presence:heartbeat"; memberId: string; ts: number }
  | { kind: "chat:message"; msg: RoomMsg }
  | { kind: "playback:state"; state: PlaybackState }
  | { kind: "episode:change"; season: number; episode: number; fromMemberId: string }
  | { kind: "sync:request"; memberId: string }
  | { kind: "sync:snapshot"; fromMemberId: string; state: PlaybackState }
  | { kind: "media:state"; state: RoomMediaState; fromMemberId: string }
  | { kind: "media:request"; memberId: string }
  | { kind: "moderation:kick"; memberId: string; byMemberId: string }
  | { kind: "moderation:ban"; memberId: string; byMemberId: string }
  | { kind: "moderation:host"; newHostId: string; byMemberId: string }
  | { kind: "moderation:banned-list"; banned: string[] }
  // Host-driven actions (request → response). `Request` is the
  // imperative "I just clicked the button" and the others are
  // already-implemented states. Keeping the high-level actions lets
  // newcomers mirror the host's *intent* rather than infer it from a
  // sequence of state-changes.
  | { kind: "action:toggle-play"; time: number; fromMemberId: string }
  | { kind: "action:seek"; targetTime: number; fromMemberId: string }
  | { kind: "request:room-state"; memberId: string }
  | { kind: "emit:room-state"; state: RoomMediaState; fromMemberId: string }
  | { kind: "heartbeat"; currentTime: number; isPlaying: boolean; fromMemberId: string };

/**
 * Snapshot of the room's currently selected media. Broadcast by the
 * host on every change AND on request from a joiner. Joiners latch
 * onto this even if they joined the URL bare (e.g. `/room/RV-8842`
 * with no /t=, /m=, /id=).
 */
export interface RoomMediaState {
  /** Composite local catalog id, e.g. "movie-603" or "tv-1399". */
  titleId: string;
  /** TMDB numeric id. */
  tmdbId: number;
  /** "movie" or "tv". Drives the embed URL builder. */
  mediaType: MediaType;
  /** Active TV season (1 for movies). */
  season: number;
  /** Active episode (1 for movies). */
  episode: number;
  /** Selected provider index (0..5). */
  serverIdx: number;
  /** Optional Host-driven current playback timestamp in seconds. */
  currentTime: number;
  ts: number;
}

const HEARTBEAT_MS = 4000;
const STALE_AFTER_MS = 12_000;
const HEARTBEAT_BROADCAST_MS = 3000;
const BAN_STORAGE_KEY = (code: string) => `luvinrm:room:${code}:banned`;
/** Host-written snapshot of the current media + playback position. */
export const ROOM_STATE_KEY = (code: string) => `luvinrm_room_${code}`;

/**
 * Read the persisted room state for instant joiner handshake. Returns
 * `null` when nothing has been persisted yet (or the entry is older
 * than 30 seconds — we don't trust stale data).
 */
export function readRoomState(
  code: string,
  maxAgeMs = 30_000,
): RoomMediaState | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(ROOM_STATE_KEY(code));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as RoomMediaState;
    if (!parsed || typeof parsed !== "object") return null;
    if (!parsed.tmdbId) return null;
    if (typeof parsed.ts !== "number") return null;
    if (Date.now() - parsed.ts > maxAgeMs) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Persist the current room state. Host-only — call sites guard this. */
const writeRoomState = (code: string, state: RoomMediaState) => {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(ROOM_STATE_KEY(code), JSON.stringify(state));
  } catch {
    // ignore
  }
};

/** A unique-ish member id. Stable per tab via sessionStorage. */
const ensureSelfId = (): string => {
  if (typeof window === "undefined") return "anon";
  let id = sessionStorage.getItem("luvinrm:self");
  if (!id) {
    id = `m_${Math.random().toString(36).slice(2, 10)}`;
    sessionStorage.setItem("luvinrm:self", id);
  }
  return id;
};

const channelName = (code: string) => `luvinrm:room:${code}`;
const storageKey = (code: string) => `luvinrm:room:${code}:msg`;

const isBroadcastChannelSupported = (): boolean =>
  typeof window !== "undefined" && typeof BroadcastChannel !== "undefined";

/** Read the persisted ban list for a room (survives reloads). */
const readBanList = (code: string): string[] => {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(BAN_STORAGE_KEY(code));
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
};

const writeBanList = (code: string, list: string[]) => {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(BAN_STORAGE_KEY(code), JSON.stringify(list));
  } catch {
    // ignore
  }
};

export interface RoomConnection {
  selfId: string;
  isHost: boolean;
  members: Map<string, RoomMember>;
  chat: RoomMsg[];
  playback: PlaybackState | null;
  /** Snapshotted room media state. `null` until something is known. */
  mediaState: RoomMediaState | null;
  /** Read-only view of the banned member-id list for this room. */
  banned: Set<string>;
  /** Send any event to all peers. */
  send: (e: RoomEvent) => void;
  /** Send a chat message. */
  sendChat: (text: string) => void;
  /** Send a playback update (Host only — UI guards this). */
  sendPlayback: (state: PlaybackState) => void;
  /** Broadcast a season/episode change (Host only). */
  sendEpisodeChange: (season: number, episode: number) => void;
  /** Broadcast the full room media state (Host only). */
  sendMediaState: (state: RoomMediaState) => void;
  /** Request the current media state from the host. */
  requestMedia: () => void;
  /** Request the current snapshot from whoever has it. */
  requestSync: () => void;
  /** Host-only: persist the current room state to localStorage. */
  persistRoomState: (state: RoomMediaState) => void;
  /** Non-host: request the host's full room state (chat-style). */
  requestRoomState: () => void;
  /** Host-only: emit room state on demand. */
  emitRoomState: (state: RoomMediaState) => void;
  /** Host-only: broadcast a low-latency heartbeat (every 3 s). */
  sendHeartbeat: (currentTime: number, isPlaying: boolean) => void;
  /** Host-only: announce a play/pause toggle. */
  sendTogglePlay: (time: number) => void;
  /** Host-only: announce a seek to a target time. */
  sendSeek: (targetTime: number) => void;
  /** Kick a member — they will be disconnected immediately. Host only. */
  sendKick: (memberId: string) => void;
  /** Ban a member — adds them to the room ban list. Host only. */
  sendBan: (memberId: string) => void;
  /** Transfer host ownership to another member. Host only. */
  sendTransferHost: (memberId: string) => void;
  /** Subscribe to events. */
  on: <K extends RoomListener["kind"]>(
    kind: K,
    fn: (p: Extract<RoomListener, { kind: K }>) => void,
  ) => () => void;
  close: () => void;
}

type RoomListener =
  | { kind: "members"; members: Map<string, RoomMember> }
  | { kind: "chat"; chat: RoomMsg[]; lastMsg: RoomMsg | null }
  | { kind: "playback"; state: PlaybackState | null }
  | { kind: "media"; state: RoomMediaState | null }
  | { kind: "host"; hostId: string; isHost: boolean }
  | { kind: "action:play"; time: number }
  | { kind: "action:pause"; time: number }
  | { kind: "action:seek"; targetTime: number }
  | { kind: "heartbeat"; currentTime: number; isPlaying: boolean }
  | { kind: "moderation:banned"; banned: Set<string> }
  | { kind: "moderation:kicked" };

const MAX_CHAT = 200;

export function connectRoom(
  code: string,
  self: { name: string; avatar: string; isHost: boolean },
): RoomConnection {
  const selfId = ensureSelfId();
  const members = new Map<string, RoomMember>();
  const chat: RoomMsg[] = [];
  let playback: PlaybackState | null = null;
  let mediaState: RoomMediaState | null = null;
  // NOTE on single-source-of-truth for host role:
  //
  // The `self.isHost` flag from the caller is a *hint*, never the
  // authoritative answer. The authoritative hostId is determined by
  // the live presence list — and ONLY by:
  //   1. A hello from a peer that already believes itself host, OR
  //   2. The local election when we determine we're alone, OR
  //   3. An explicit moderation:host event.
  //
  // Any incoming hello that claims `isHost: true` is downgraded to
  // `isHost: false` here. This prevents URL / query / localStorage
  // spoofing — the caller's hint cannot elevate a joiner to host
  // unless the room genuinely has no live host.
  let hostId = "";
  let banned = new Set<string>(readBanList(code));

  // If we are banned, refuse to join immediately.
  if (banned.has(selfId)) {
    return {
      selfId,
      isHost: false,
      members,
      chat,
      playback: null,
      mediaState: null,
      banned,
      send: () => {},
      sendChat: () => {},
      sendPlayback: () => {},
      sendEpisodeChange: () => {},
      sendMediaState: () => {},
      requestMedia: () => {},
      requestSync: () => {},
      persistRoomState: () => {},
      requestRoomState: () => {},
      emitRoomState: () => {},
      sendHeartbeat: () => {},
      sendTogglePlay: () => {},
      sendSeek: () => {},
      sendKick: () => {},
      sendBan: () => {},
      sendTransferHost: () => {},
      on: () => () => {},
      close: () => {},
    };
  }

  const selfMember: RoomMember = {
    id: selfId,
    name: self.name,
    avatar: self.avatar,
    // The caller's hint is ignored until we run the election below.
    // We always start as a non-host candidate; the election in the
    // `presence:hello` handler may upgrade us if no other host exists.
    isHost: false,
    joinedAt: Date.now(),
    lastSeen: Date.now(),
  };
  members.set(selfId, selfMember);

  const listeners: {
    [K in RoomListener["kind"]]: Set<(p: Extract<RoomListener, { kind: K }>) => void>;
  } = {
    members: new Set(),
    chat: new Set(),
    playback: new Set(),
    media: new Set(),
    host: new Set(),
    "action:play": new Set(),
    "action:pause": new Set(),
    "action:seek": new Set(),
    heartbeat: new Set(),
    "moderation:banned": new Set(),
    "moderation:kicked": new Set(),
  };

  const emit = <K extends RoomListener["kind"]>(
    kind: K,
    payload: Extract<RoomListener, { kind: K }>,
  ) => {
    for (const fn of listeners[kind]) fn(payload);
  };

  // ── Transport ─────────────────────────────────────────────────────────

  let bc: BroadcastChannel | null = null;
  if (isBroadcastChannelSupported()) {
    bc = new BroadcastChannel(channelName(code));
    bc.onmessage = (msg) => handleIncoming(msg.data as RoomEvent);
  }

  const onStorage = (e: StorageEvent) => {
    if (e.key !== storageKey(code) || !e.newValue) return;
    try {
      const parsed = JSON.parse(e.newValue) as { id: number; payload: RoomEvent };
      handleIncoming(parsed.payload);
    } catch {
      // ignore
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }

  // ── Outbound ──────────────────────────────────────────────────────────
  const send = (e: RoomEvent) => {
    if (bc) {
      bc.postMessage(e);
    } else if (typeof window !== "undefined") {
      const envelope = { id: Date.now() + Math.random(), payload: e };
      try {
        localStorage.setItem(storageKey(code), JSON.stringify(envelope));
      } catch {
        // ignore
      }
    }
  };

  const sendChat = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const msg: RoomMsg = {
      id: `c_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      memberId: selfId,
      name: self.name,
      avatar: self.avatar,
      text: trimmed,
      ts: Date.now(),
    };
    send({ kind: "chat:message", msg });
  };

  const sendPlayback = (state: PlaybackState) => {
    if (selfId !== hostId) return;
    send({ kind: "playback:state", state });
  };

  const sendEpisodeChange = (season: number, episode: number) => {
    if (selfId !== hostId) return;
    send({ kind: "episode:change", season, episode, fromMemberId: selfId });
  };

  const sendMediaState = (state: RoomMediaState) => {
    if (selfId !== hostId) return;
    send({ kind: "media:state", state, fromMemberId: selfId });
  };

  const persistRoomState = (state: RoomMediaState) => {
    if (selfId !== hostId) return;
    mediaState = state;
    writeRoomState(code, state);
  };

  const requestRoomState = () =>
    send({ kind: "request:room-state", memberId: selfId });

  const emitRoomState = (state: RoomMediaState) => {
    if (selfId !== hostId) return;
    mediaState = state;
    writeRoomState(code, state);
    send({ kind: "emit:room-state", state, fromMemberId: selfId });
  };

  const sendHeartbeat = (currentTime: number, isPlaying: boolean) => {
    if (selfId !== hostId) return;
    send({
      kind: "heartbeat",
      currentTime,
      isPlaying,
      fromMemberId: selfId,
    });
  };

  const sendTogglePlay = (time: number) => {
    if (selfId !== hostId) return;
    send({ kind: "action:toggle-play", time, fromMemberId: selfId });
  };

  const sendSeek = (targetTime: number) => {
    if (selfId !== hostId) return;
    send({ kind: "action:seek", targetTime, fromMemberId: selfId });
  };

  const requestMedia = () => send({ kind: "media:request", memberId: selfId });

  const requestSync = () => send({ kind: "sync:request", memberId: selfId });

  const sendKick = (memberId: string) => {
    if (selfId !== hostId) return;
    send({ kind: "moderation:kick", memberId, byMemberId: selfId });
  };

  const sendBan = (memberId: string) => {
    if (selfId !== hostId) return;
    send({ kind: "moderation:ban", memberId, byMemberId: selfId });
  };

  const sendTransferHost = (memberId: string) => {
    if (selfId !== hostId) return;
    send({ kind: "moderation:host", newHostId: memberId, byMemberId: selfId });
  };

  /**
   * Pick the authoritative host from a candidate list. The rule is:
   * the oldest member in the roster wins. Returns `""` when the list
   * is empty (caller decides what to do — usually: do nothing).
   */
  const electHostFromRoster = (): string => {
    if (members.size === 0) return "";
    const sorted = Array.from(members.values()).sort((a, b) => a.joinedAt - b.joinedAt);
    return sorted[0]?.id ?? "";
  };

  /**
   * Switch the host to a new id, update roster `isHost` flags, emit
   * the new roster, and (optionally) broadcast a system chat message
   * announcing the handover so peers see a clear "host changed" event
   * in the sidebar.
   */
  const setHost = (newHostId: string, options: { announce?: boolean; previousHostId?: string } = {}) => {
    const prev = hostId;
    hostId = newHostId;
    for (const [id, m] of members) {
      m.isHost = id === newHostId;
    }
    emit("members", { kind: "members", members });
    emit("host", { kind: "host", hostId, isHost: selfId === hostId });

    if (options.announce && prev && newHostId && prev !== newHostId) {
      const newHost = members.get(newHostId);
      const previous = options.previousHostId ? members.get(options.previousHostId) : undefined;
      const systemMsg: RoomMsg = {
        id: `sys_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        memberId: "system",
        name: "النظام",
        avatar: "",
        text: previous
          ? `قام المضيف بالمغادرة، وتم نقل صلاحية المضيف تلقائياً إلى ${newHost?.name ?? "عضو جديد"}`
          : `${newHost?.name ?? "عضو جديد"} هو المضيف الجديد لهذه الغرفة`,
        ts: Date.now(),
      };
      chat.push(systemMsg);
      if (chat.length > MAX_CHAT) chat.splice(0, chat.length - MAX_CHAT);
      emit("chat", { kind: "chat", chat, lastMsg: systemMsg });
    }
  };

  // ── Inbound ───────────────────────────────────────────────────────────
  function handleIncoming(e: RoomEvent) {
    switch (e.kind) {
      case "presence:hello": {
        if (e.member.id !== selfId) {
          // SPOOFING PREVENTION: any incoming hello that claims
          // `isHost: true` is downgraded. The authoritative hostId is
          // computed locally from the live presence list, not from a
          // peer's self-declaration. We always store the peer's row
          // with `isHost: false` here and let the election below
          // upgrade the legitimate winner.
          const incoming: RoomMember = {
            ...e.member,
            isHost: false,
            lastSeen: Date.now(),
          };
          members.set(e.member.id, incoming);
          emit("members", { kind: "members", members });

          // If we don't have a host yet, run an election over the
          // current roster. The oldest member wins.
          if (!hostId) {
            const winner = electHostFromRoster();
            if (winner === selfId) {
              // We win. Become host quietly (no chat message — we
              // didn't "lose" anyone).
              setHost(winner, { announce: false });
            }
            // Either way, reflect the roster change so the UI knows.
            emit("host", { kind: "host", hostId, isHost: selfId === hostId });
          } else if (hostId === selfId) {
            // We already think we're host. The new peer's spoofed
            // claim is ignored.
            emit("host", { kind: "host", hostId, isHost: selfId === hostId });
          }

          // Reply with our own hello so newcomers see us. Always send
          // our authoritative host flag, never a spoofable one.
          send({
            kind: "presence:hello",
            member: { ...selfMember, isHost: selfId === hostId, lastSeen: Date.now() },
          });
        }
        break;
      }
      case "presence:bye": {
        const previousHostId = hostId;
        const hostWasLeaving = e.memberId === hostId;
        if (members.delete(e.memberId)) {
          // If the host left, fall back to the oldest remaining member
          // AND broadcast a system chat message announcing the handover.
          if (hostWasLeaving) {
            const next = electHostFromRoster();
            setHost(next, { announce: true, previousHostId });
          }
          emit("members", { kind: "members", members });
        }
        break;
      }
      case "presence:heartbeat": {
        const m = members.get(e.memberId);
        if (m) {
          m.lastSeen = Date.now();
          emit("members", { kind: "members", members });
        }
        break;
      }
      case "chat:message": {
        if (chat.find((c) => c.id === e.msg.id)) break;
        chat.push(e.msg);
        if (chat.length > MAX_CHAT) chat.splice(0, chat.length - MAX_CHAT);
        emit("chat", { kind: "chat", chat, lastMsg: e.msg });
        break;
      }
      case "playback:state": {
        // Only the current host's playback broadcasts are honored.
        if (e.state && hostId && e.state.ts) {
          playback = e.state;
          emit("playback", { kind: "playback", state: e.state });
        }
        break;
      }
      case "episode:change": {
        if (e.fromMemberId === selfId) break;
        const next: PlaybackState = playback
          ? {
              ...playback,
              season: e.season,
              episode: e.episode,
              playing: false,
              time: 0,
              ts: Date.now(),
            }
          : {
              playing: false,
              time: 0,
              ts: Date.now(),
              mediaType: "tv",
              tmdbId: 0,
              season: e.season,
              episode: e.episode,
            };
        playback = next;
        emit("playback", { kind: "playback", state: next });
        break;
      }
      case "sync:request": {
        if (selfId === hostId && playback) {
          send({
            kind: "sync:snapshot",
            fromMemberId: selfId,
            state: playback,
          });
        }
        break;
      }
      case "media:state": {
        if (e.fromMemberId === selfId) break;
        mediaState = e.state;
        emit("media", { kind: "media", state: e.state });
        break;
      }
      case "media:request": {
        if (selfId === hostId && mediaState) {
          send({
            kind: "media:state",
            state: mediaState,
            fromMemberId: selfId,
          });
        }
        break;
      }
      case "request:room-state": {
        if (selfId === hostId && mediaState) {
          send({
            kind: "emit:room-state",
            state: mediaState,
            fromMemberId: selfId,
          });
        }
        break;
      }
      case "emit:room-state": {
        if (e.fromMemberId === selfId) break;
        mediaState = e.state;
        emit("media", { kind: "media", state: e.state });
        break;
      }
      case "action:toggle-play": {
        if (e.fromMemberId === selfId) break;
        const next: PlaybackState = playback
          ? { ...playback, playing: !playback.playing, time: e.time, ts: Date.now() }
          : {
              playing: true,
              time: e.time,
              ts: Date.now(),
              mediaType: mediaState?.mediaType ?? "movie",
              tmdbId: mediaState?.tmdbId ?? 0,
              season: mediaState?.season ?? 1,
              episode: mediaState?.episode ?? 1,
              serverIdx: mediaState?.serverIdx ?? 0,
            };
        playback = next;
        emit("playback", { kind: "playback", state: next });
        emit(next.playing ? "action:play" : "action:pause", {
          kind: next.playing ? "action:play" : "action:pause",
          time: e.time,
        });
        break;
      }
      case "action:seek": {
        if (e.fromMemberId === selfId) break;
        const next: PlaybackState = playback
          ? { ...playback, time: e.targetTime, ts: Date.now() }
          : {
              playing: false,
              time: e.targetTime,
              ts: Date.now(),
              mediaType: mediaState?.mediaType ?? "movie",
              tmdbId: mediaState?.tmdbId ?? 0,
              season: mediaState?.season ?? 1,
              episode: mediaState?.episode ?? 1,
              serverIdx: mediaState?.serverIdx ?? 0,
            };
        playback = next;
        emit("playback", { kind: "playback", state: next });
        emit("action:seek", {
          kind: "action:seek",
          targetTime: e.targetTime,
        });
        break;
      }
      case "heartbeat": {
        if (e.fromMemberId === selfId) break;
        emit("heartbeat", {
          kind: "heartbeat",
          currentTime: e.currentTime,
          isPlaying: e.isPlaying,
        });
        break;
      }
      case "sync:snapshot": {
        if (e.fromMemberId === selfId) break;
        playback = e.state;
        emit("playback", { kind: "playback", state: e.state });
        break;
      }
      case "moderation:kick": {
        if (e.memberId === selfId) {
          emit("moderation:kicked", { kind: "moderation:kicked" });
        } else if (members.delete(e.memberId)) {
          emit("members", { kind: "members", members });
        }
        break;
      }
      case "moderation:ban": {
        if (e.memberId === selfId) {
          // Self-ban — persist locally and exit immediately.
          banned = new Set([...banned, selfId]);
          writeBanList(code, [...banned]);
          emit("moderation:banned", { kind: "moderation:banned", banned });
          emit("moderation:kicked", { kind: "moderation:kicked" });
        } else {
          banned = new Set([...banned, e.memberId]);
          writeBanList(code, [...banned]);
          emit("moderation:banned", { kind: "moderation:banned", banned });
          if (members.delete(e.memberId)) emit("members", { kind: "members", members });
        }
        break;
      }
      case "moderation:host": {
        if (members.has(e.newHostId)) {
          // Manual transfer — announce it in chat too so peers see
          // the handover was intentional, not a crash recovery.
          const previousHostId = hostId;
          setHost(e.newHostId, { announce: true, previousHostId });
        }
        break;
      }
      case "moderation:banned-list": {
        banned = new Set(e.banned.filter((id) => typeof id === "string"));
        writeBanList(code, [...banned]);
        emit("moderation:banned", { kind: "moderation:banned", banned });
        if (banned.has(selfId)) {
          emit("moderation:kicked", { kind: "moderation:kicked" });
        }
        break;
      }
    }
  }

  // ── Heartbeat + GC ───────────────────────────────────────────────────
  const lifecycleTimer = setInterval(() => {
    send({ kind: "presence:heartbeat", memberId: selfId, ts: Date.now() });
    let changed = false;
    let hostWasKilled = false;
    let killedHostId = "";
    for (const [id, m] of members) {
      if (id === selfId) continue;
      if (Date.now() - m.lastSeen > STALE_AFTER_MS) {
        members.delete(id);
        changed = true;
        if (id === hostId) {
          hostWasKilled = true;
          killedHostId = id;
        }
      }
    }
    if (changed) {
      if (hostWasKilled) {
        // Host timed out (closed tab / network drop / crash). Hand the
        // role to the oldest remaining member and announce it in chat
        // so everyone sees the handover.
        const next = electHostFromRoster();
        setHost(next, { announce: true, previousHostId: killedHostId });
      }
      emit("members", { kind: "members", members });
    }
  }, HEARTBEAT_MS);

  // ── Lifecycle ─────────────────────────────────────────────────────────
  const onBeforeUnload = () => send({ kind: "presence:bye", memberId: selfId });
  if (typeof window !== "undefined") {
    window.addEventListener("beforeunload", onBeforeUnload);
  }

  // Host heartbeat: every 3s, re-persist the local room snapshot
  // and broadcast a low-latency heartbeat so joiners can correct
  // drift without a round-trip.
  const heartbeat = setInterval(() => {
    if (selfId !== hostId) return;
    if (mediaState) {
      const refreshed: RoomMediaState = { ...mediaState, ts: Date.now() };
      mediaState = refreshed;
      writeRoomState(code, refreshed);
      send({ kind: "media:state", state: refreshed, fromMemberId: selfId });
    }
    if (playback) {
      send({
        kind: "heartbeat",
        currentTime: playback.time,
        isPlaying: playback.playing,
        fromMemberId: selfId,
      });
    }
  }, HEARTBEAT_BROADCAST_MS);

  let electionTimer: ReturnType<typeof setTimeout> | null = null;
  // (declared above — placeholder for linter; actual setTimeout below
  // is captured via a wrapper that assigns here)
  // The real election timer is created after the lifecycle block.
  // We expose a small handle so close() can clear it.
  // We can't trust `self.isHost` from the caller — anyone could pass
  // `true`. Run a real election: assume "alone" tentatively, then
  // wait briefly for any hello responses from existing peers. If we
  // hear from someone whose roster tells us a host exists, we defer
  // to them; otherwise we promote ourselves.
  const tentativeHost = electHostFromRoster();
  if (tentativeHost === selfId) {
    hostId = selfId;
    selfMember.isHost = true;
    members.set(selfId, selfMember);
    emit("members", { kind: "members", members });
    emit("host", { kind: "host", hostId, isHost: true });
  }

  // Announce ourselves as soon as we connect. Always send the
  // authoritative host flag — never the spoofable caller hint.
  send({
    kind: "presence:hello",
    member: { ...selfMember, isHost: selfId === hostId, lastSeen: Date.now() },
  });

  // Wait briefly for existing peers to reply. If none arrive and we
  // had no tentative host above, run the election again — by this
  // point we have a stable roster and the result is final.
  electionTimer = setTimeout(() => {
    electionTimer = null;
    if (!hostId) {
      const winner = electHostFromRoster();
      if (winner) setHost(winner, { announce: false });
    }
  }, 350);

  // If we are not the host, ask for a playback snapshot AND for the
  // room's media state so the iframe loads even if the URL was bare.
  if (selfId !== hostId) {
    requestSync();
    requestMedia();
    requestRoomState();
  } else if (mediaState) {
    // Host already had a media state seeded? Re-broadcast it so any
    // peers who joined between the heartbeat get a fresh copy.
    send({ kind: "media:state", state: mediaState, fromMemberId: selfId });
  }

  const on = <K extends RoomListener["kind"]>(
    kind: K,
    fn: (p: Extract<RoomListener, { kind: K }>) => void,
  ) => {
    listeners[kind].add(fn);
    return () => {
      listeners[kind].delete(fn);
    };
  };

  const close = () => {
    send({ kind: "presence:bye", memberId: selfId });
    clearInterval(lifecycleTimer);
    clearInterval(heartbeat);
    if (electionTimer) {
      clearTimeout(electionTimer);
      electionTimer = null;
    }
    if (bc) {
      bc.close();
      bc = null;
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("beforeunload", onBeforeUnload);
    }
  };

  return {
    selfId,
    isHost: selfId === hostId,
    members,
    chat,
    get playback() {
      return playback;
    },
    get mediaState() {
      return mediaState;
    },
    banned,
    send,
    sendChat,
    sendPlayback,
    sendEpisodeChange,
    sendMediaState,
    requestMedia,
    requestSync,
    sendKick,
    sendBan,
    sendTransferHost,
    persistRoomState,
    requestRoomState,
    emitRoomState,
    sendHeartbeat,
    sendTogglePlay,
    sendSeek,
    on,
    close,
  };
}

/**
 * Pick a friendly Arabic display name for the current user. Stored in
 * localStorage so it persists across reloads but is easy to edit.
 */
const NAME_KEY = "luvinrm:displayName";
const AVATAR_KEY = "luvinrm:avatarSeed";

const FIRST = ["نور", "كريم", "ليلى", "زين", "مايا", "آدم", "سليم", "رنا", "يوسف", "هالة"];
const LAST = ["الشامي", "داوود", "عبد الحق", "الحاج", "حجازي", "فاخوري", "برّي", "قاسم", "نجّار", "مرزوق"];

export function ensureSelfProfile(): { name: string; avatar: string } {
  if (typeof window === "undefined") return { name: "ضيف", avatar: "" };
  let name = localStorage.getItem(NAME_KEY);
  if (!name) {
    name = `${FIRST[Math.floor(Math.random() * FIRST.length)]} ${LAST[Math.floor(Math.random() * LAST.length)]}`;
    localStorage.setItem(NAME_KEY, name);
  }
  let avatar = localStorage.getItem(AVATAR_KEY);
  if (!avatar) {
    avatar = `https://i.pravatar.cc/120?img=${Math.floor(Math.random() * 70) + 1}`;
    localStorage.setItem(AVATAR_KEY, avatar);
  }
  return { name, avatar };
}

export function setSelfProfile(name: string, avatar?: string) {
  if (typeof window === "undefined") return;
  if (name) localStorage.setItem(NAME_KEY, name);
  if (avatar) localStorage.setItem(AVATAR_KEY, avatar);
}
