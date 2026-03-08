type Level = 'info' | 'warn' | 'error' | 'debug';

function ts(): string {
  return new Date().toISOString();
}

function log(level: Level, msg: string, data?: Record<string, unknown>): void {
  const entry = data
    ? `${ts()} [${level.toUpperCase()}] ${msg} ${JSON.stringify(data)}`
    : `${ts()} [${level.toUpperCase()}] ${msg}`;
  if (level === 'error') {
    console.error(entry);
  } else {
    console.log(entry);
  }
}

export const logger = {
  info: (msg: string, data?: Record<string, unknown>) => log('info', msg, data),
  warn: (msg: string, data?: Record<string, unknown>) => log('warn', msg, data),
  error: (msg: string, data?: Record<string, unknown>) => log('error', msg, data),
  debug: (msg: string, data?: Record<string, unknown>) => log('debug', msg, data),
};
