/**
 * Whether this is development: nobody has to log in, and everybody has every permission. Only if
 * it is asked for by name, so that a setting that was forgotten opens nothing.
 */
export function isDevelopment(mode = process.env['NODE_ENV']): boolean {
  return mode === 'development';
}

/** Decides it for the libraries too: some take a setting that is not there for development, or `staging`. */
export function settleMode(): boolean {
  const isDev = isDevelopment();
  process.env['NODE_ENV'] = isDev ? 'development' : 'production';
  return isDev;
}
