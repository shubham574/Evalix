export const VOICE_STATES = Object.freeze({
  IDLE: 'IDLE',
  CONNECTING: 'CONNECTING',
  CONNECTED: 'CONNECTED',
  LISTENING: 'LISTENING',
  PROCESSING: 'PROCESSING',
  SPEAKING: 'SPEAKING',
  INTERRUPTED: 'INTERRUPTED',
  PAUSED: 'PAUSED',
  RECONNECTING: 'RECONNECTING',
  ERROR: 'ERROR',
  COMPLETED: 'COMPLETED',
});

export const VOICE_STATE_LABELS = {
  IDLE: 'Not connected',
  CONNECTING: 'Connecting…',
  CONNECTED: 'Connected',
  LISTENING: 'Listening',
  PROCESSING: 'Thinking…',
  SPEAKING: 'Shristi is speaking',
  INTERRUPTED: 'Interrupted',
  PAUSED: 'Paused',
  RECONNECTING: 'Reconnecting…',
  ERROR: 'Connection problem',
  COMPLETED: 'Interview complete',
};

/** States from which no further automatic transitions happen. */
export const TERMINAL_VOICE_STATES = new Set([VOICE_STATES.COMPLETED, VOICE_STATES.ERROR]);
