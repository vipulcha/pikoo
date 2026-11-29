// ============================================
// Pikoo - Audio Utilities (Web Audio API)
// ============================================

import { trace } from "./trace";

// Audio context singleton
let audioContext: AudioContext | null = null;
let noiseNode: AudioBufferSourceNode | null = null;
let gainNode: GainNode | null = null;

function getAudioContext(): AudioContext {
  if (!audioContext) {
    audioContext = new AudioContext();
  }
  return audioContext;
}

// Generate noise buffer
function generateNoiseBuffer(type: "white" | "brown" | "pink", duration: number = 2): AudioBuffer {
  const ctx = getAudioContext();
  const bufferSize = ctx.sampleRate * duration;
  const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
  const data = buffer.getChannelData(0);

  if (type === "white") {
    // White noise: random values
    for (let i = 0; i < bufferSize; i++) {
      data[i] = Math.random() * 2 - 1;
    }
  } else if (type === "brown") {
    // Brown noise: integrated white noise (random walk)
    let lastOut = 0;
    for (let i = 0; i < bufferSize; i++) {
      const white = Math.random() * 2 - 1;
      data[i] = (lastOut + 0.02 * white) / 1.02;
      lastOut = data[i];
      data[i] *= 3.5; // Boost volume
    }
  } else if (type === "pink") {
    // Pink noise: using Paul Kellet's refined method
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < bufferSize; i++) {
      const white = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
      data[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362;
      data[i] *= 0.11; // Normalize
      b6 = white * 0.115926;
    }
  }

  return buffer;
}

// Start playing noise
export function startNoise(type: "white" | "brown" | "pink", volume: number = 0.5): void {
  stopNoise(); // Stop any existing noise

  const ctx = getAudioContext();

  // Resume context if suspended (browser autoplay policy)
  if (ctx.state === "suspended") {
    ctx.resume();
  }

  const buffer = generateNoiseBuffer(type);

  noiseNode = ctx.createBufferSource();
  noiseNode.buffer = buffer;
  noiseNode.loop = true;

  gainNode = ctx.createGain();
  gainNode.gain.value = volume;

  noiseNode.connect(gainNode);
  gainNode.connect(ctx.destination);

  noiseNode.start();
}

// Stop playing noise
export function stopNoise(): void {
  if (noiseNode) {
    try {
      noiseNode.stop();
      noiseNode.disconnect();
    } catch {
      // Ignore errors if already stopped
    }
    noiseNode = null;
  }
  if (gainNode) {
    gainNode.disconnect();
    gainNode = null;
  }
}

// Set noise volume
export function setNoiseVolume(volume: number): void {
  if (gainNode) {
    gainNode.gain.value = Math.max(0, Math.min(1, volume));
  }
}

// Check if noise is playing
export function isNoisePlaying(): boolean {
  return noiseNode !== null;
}

// Sound types configuration
export const SOUND_OPTIONS = [
  { id: "off", label: "Off", icon: "🔇", type: "none" },
  { id: "white", label: "White Noise", icon: "📻", type: "noise" },
  { id: "brown", label: "Brown Noise", icon: "🟤", type: "noise" },
  { id: "pink", label: "Pink Noise", icon: "🩷", type: "noise" },
  { id: "rain", label: "Rain", icon: "🌧️", type: "file" },
  { id: "cafe", label: "Café", icon: "☕", type: "file" },
  { id: "lofi", label: "Lo-fi", icon: "🎵", type: "file" },
] as const;

export type SoundId = typeof SOUND_OPTIONS[number]["id"];

// Get sound file URL
export function getSoundFileUrl(soundId: string): string {
  return `/sounds/${soundId}.mp3`;
}

// ============================================
// Browser Notifications (works in background tabs)
// ============================================

// Check if notifications are supported and get permission status
export function getNotificationPermission(): NotificationPermission | "unsupported" {
  if (typeof window === "undefined" || !("Notification" in window)) {
    return "unsupported";
  }
  return Notification.permission;
}

// Request notification permission
// `where` says which button asked, for the usage trace of the answer
export async function requestNotificationPermission(where?: string): Promise<NotificationPermission | "unsupported"> {
  if (typeof window === "undefined" || !("Notification" in window)) {
    return "unsupported";
  }

  if (Notification.permission === "granted") {
    return "granted";
  }

  if (Notification.permission !== "denied") {
    const permission = await Notification.requestPermission();
    trace("notify", { result: permission, where });
    if (permission === "granted") void notifyWorker();
    return permission;
  }

  return Notification.permission;
}

// Chrome on Android can't show a notification from the page (`new Notification`
// throws there); only a service worker can. public/notify-sw.js does just that: no
// fetch handler, no caching, and a scope no page lives at, so it can't change how
// any page loads. It's only registered once notifications are allowed.
const NOTIFY_SW_URL = "/notify-sw.js";
const NOTIFY_SW_SCOPE = "/notify-sw/";
let notifyWorkerReady: Promise<ServiceWorkerRegistration | null> | null = null;

function notifyWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return Promise.resolve(null);
  if (!notifyWorkerReady) {
    const ready = (async () => {
      const reg = await navigator.serviceWorker.register(NOTIFY_SW_URL, { scope: NOTIFY_SW_SCOPE });
      const sw = reg.installing ?? reg.waiting;
      if (!reg.active && sw) {
        await new Promise<void>((resolve) => {
          const check = () => {
            if (sw.state === "activated" || sw.state === "redundant") resolve();
          };
          sw.addEventListener("statechange", check);
          check();
        });
      }
      return reg.active ? reg : null;
    })();
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000));
    notifyWorkerReady = Promise.race([ready, timeout]).catch(() => null);
    // Try again next time if it didn't work out
    void notifyWorkerReady.then((reg) => { if (!reg) notifyWorkerReady = null; });
  }
  return notifyWorkerReady;
}

/** Gets the notification worker ready ahead of time when notifications are already allowed */
export function prepareNotifications(): void {
  if (getNotificationPermission() === "granted") void notifyWorker();
}

// Show a browser notification (works even in background tabs). Never throws, so
// the chime after it always plays.
function showNotification(title: string, body: string, tag: string): void {
  if (typeof window === "undefined" || !("Notification" in window)) {
    return;
  }

  if (Notification.permission !== "granted") return;

  try {
    const notification = new Notification(title, {
      body,
      tag, // Prevents duplicate notifications
      icon: "/favicon.ico",
      requireInteraction: false,
      silent: false, // Allow system sound
    });

    // Auto-close after 5 seconds
    setTimeout(() => notification.close(), 5000);

    // Focus the tab when clicked
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
    return;
  } catch {
    // Android Chrome: only a service worker may show it (below)
  }

  const url = window.location.href;
  void notifyWorker()
    .then((reg) => reg?.showNotification(title, { body, tag, icon: "/favicon.ico", data: { url } }))
    .catch((e) => console.warn("Failed to show notification:", e));
}

// ============================================
// Notification Sounds (Generated)
// ============================================

// Helper to ensure AudioContext is ready before playing
async function ensureAudioContextReady(): Promise<AudioContext> {
  const ctx = getAudioContext();

  if (ctx.state === "suspended") {
    try {
      await ctx.resume();
    } catch (e) {
      console.warn("Failed to resume AudioContext:", e);
    }
  }

  return ctx;
}

// Play audio chime (only works when tab is active)
async function playChime(frequencies: number[], type: OscillatorType = "sine", spacing: number = 0.15): Promise<void> {
  try {
    const ctx = await ensureAudioContextReady();
    const now = ctx.currentTime;

    frequencies.forEach((freq, index) => {
      const oscillator = ctx.createOscillator();
      const gainNode = ctx.createGain();

      oscillator.type = type;
      oscillator.frequency.value = freq;

      const startTime = now + index * spacing;
      gainNode.gain.setValueAtTime(0, startTime);
      gainNode.gain.linearRampToValueAtTime(0.3, startTime + 0.05);
      gainNode.gain.exponentialRampToValueAtTime(0.01, startTime + 0.8);

      oscillator.connect(gainNode);
      gainNode.connect(ctx.destination);

      oscillator.start(startTime);
      oscillator.stop(startTime + 0.8);
    });
  } catch (e) {
    console.warn("Failed to play chime:", e);
  }
}

// Notify when focus session ends (break time!)
export async function notifyFocusEnd(): Promise<void> {
  // Show browser notification (works in background)
  showNotification(
    "Focus session complete! 🎉",
    "Great work! Time for a well-deserved break.",
    "pikoo-focus-end"
  );

  // Also try to play audio chime (only works if tab is active)
  await playChime([523.25, 659.25, 783.99], "sine", 0.15); // C5, E5, G5 ascending
}

// Notify when break ends (time to focus)
export async function notifyBreakEnd(): Promise<void> {
  // Show browser notification (works in background)
  showNotification(
    "Break is over! 💪",
    "Ready to get back to work?",
    "pikoo-break-end"
  );

  // Also try to play audio chime (only works if tab is active)
  await playChime([659.25, 523.25], "triangle", 0.2); // E5, C5 descending
}

// Notify when someone joins the room
export async function notifyRoomJoin(name: string): Promise<void> {
  // Show browser notification
  showNotification(
    "New user joined! 👋",
    `${name} has entered the room.`,
    "pikoo-join"
  );

  // Play subtle chime
  await playChime([440, 554.37], "sine", 0.1); // A4, C#5
}

// Legacy function names for backwards compatibility
export const playFocusEndSound = notifyFocusEnd;
export const playBreakEndSound = notifyBreakEnd;

// Developer dashboard alerts (someone joined a room, a suggestion arrived)
export async function notifyActivity(title: string, body: string, tag: string): Promise<void> {
  showNotification(title, body, tag);
  await playChime([587.33, 880], "sine", 0.12); // D5, A5
}
